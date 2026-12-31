import { networkFields } from './diagnostic-fields.mjs';
import { ChatHealth } from './chat-health.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import qrcode from 'qrcode';
import { ServiceError } from './service-error.mjs';
import { createWeChatApi, trustedWeChatUrl, weChatBase } from './wechat-ilink.mjs';
import { WeChatChat } from './wechat-chat.mjs';

// Fast recovery for a short interruption. Spread retries across clients during an outage.
export function reconnectDelay(failures, random = Math.random, error) {
  const tls=error && networkFields(error).network_error_stage==='tls';
  const base = Math.min(240_000, (tls ? 30_000 : 1000) * 2 ** Math.min(8, failures - 1));
  return !tls && failures <= 2 ? base : Math.round(base * (1 + random() / 4));
}

const qrLifetime = 5 * 60_000;
const string = (value, max) => typeof value === 'string' && value.length <= max ? value.trim() : '';

function displayName(data) {
  const name = string(data.ilink_user_name || data.nickname || data.userName, 64);
  return name && !/[\p{Cc}\p{Cf}@]/u.test(name)
    && ![data.owner, data.token, data.ilink_bot_id, data.ilink_user_id, data.bot_token].includes(name) ? name : undefined;
}

async function renderBindingQr(href) {
  // Never require a working image encoder to display an inline QR, or vice versa.
  const options = { width: 256, margin: 4 };
  let qr, modules;
  try {
    modules = qrcode.create(href).modules.data.join('');
  } catch { /* Try the independent encoder below. */ }
  try {
    qr = await qrcode.toDataURL(href, options);
  } catch {
    try {
      const svg = await qrcode.toString(href, { ...options, type: 'svg' });
      qr = 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
    } catch { /* The client can draw modules without an image. */ }
  }
  if (!modules) {
    try {
      // Pure ESM, independent of the host's CommonJS qrcode and PNG dependencies.
      const { encode } = await import('uqr');
      const { data } = encode(href, { border: 0, ecc: 'M' });
      modules = data.map(row => row.map(Number).join('')).join('');
    } catch (error) {
      if (!qr) throw error;
    }
  }
  return { qr, modules };
}

export class WeChatBinding {
  #account;
  #state = 'unbound';
  #flow;
  #listener;
  #chat;
  #closed = false;
  #jobs = new Set();
  #lastDelivery;
  #health;

  constructor(dataDir, { api = createWeChatApi(), askAgent, diagnose, record, binding, replyRecovery } = {}) {
    this.path = resolve(dataDir, 'wechat-binding.json');
    this.api = api;
    this.askAgent = askAgent;
    this.replyRecovery = replyRecovery;
    this.diagnose = diagnose;
    this.binding = binding;
    this.record = record;
    try {
      const data = JSON.parse(readFileSync(this.path, 'utf8'));
      if (!string(data.id, 36) || !string(data.owner, 512) || !string(data.token, 8192)) throw new Error('Invalid WeChat account');
      this.#account = { id: data.id, botId:string(data.botId,512), userName: displayName(data), owner: data.owner, token: data.token, base: weChatBase(data.base),
        replyId: string(data.replyId, 36), cursor: string(data.cursor, 65_536), context: string(data.context, 8192),
        replyAt: Number.isSafeInteger(data.replyAt) ? data.replyAt : undefined,
        recent: Array.isArray(data.recent) ? data.recent.slice(-256).filter(id => typeof id==='string' && /^[a-f0-9]{64}$/.test(id)) : [] };
      if (data.expired === true) this.#state = 'expired';
      else this.#startListener();
    } catch (error) {
      if (error.code !== 'ENOENT') this.#state = 'error';
    }
  }

  get replyId() { return this.#account?.replyId; }
  get hasContext() { return Boolean(this.#account?.context); }
  get replyAt() { return this.#account?.replyAt; }
  get generation() { return this.#account?.id; }

  status() {
    const flow = this.#flow;
    const pendingReply = this.#chat?.replies.status;
    if (flow?.phase === 'verification' && Date.now() >= flow.deadline) this.#endFlow(flow, 'expired');
    return {
      state: this.#state,
      ...(this.#account ? { connection: this.#health?.snapshot ?? { state: 'authorization' }, userName: this.#account.userName || '当前用户' } : {}),
      ...(pendingReply && {pendingReply}),
      ...(this.#lastDelivery ? { lastDelivery: this.#lastDelivery } : {}),
      ...(flow?.phase ? { flow: { id: flow.id, state: flow.phase, ...(flow.reason ? { reason: flow.reason } : {}), ...(flow.phase === 'waiting' ? { qr: flow.qr, modules: flow.modules, remainingSeconds:Math.max(0,Math.ceil((flow.deadline-Date.now())/1000)) } : {}) } } : {}),
    };
  }

  #track(job) {
    this.#jobs.add(job);
    job.then(() => this.#jobs.delete(job), () => this.#jobs.delete(job));
    return job;
  }

  async begin(rebind = false, origin) {
    this.status();
    if (this.#closed || (this.#state !== 'unbound' && !rebind)) throw new ServiceError(409, '请先停用当前微信绑定');
    const previous = this.#flow;
    if (previous && !['failed', 'expired'].includes(previous.phase)) {
      if (previous.phase) return this.status();
      throw new ServiceError(409, '正在生成微信二维码，请稍后查看');
    }
    previous?.controller.abort();
    const flow = { id: randomUUID(), controller: new AbortController(), deadline: Date.now() + qrLifetime };
    flow.finish = this.binding?.('wechat',rebind,origin);
    if (flow.finish) flow.timeout = setTimeout(() => {
      if (flow.phase === 'verification') this.#endFlow(flow,'expired');
    },qrLifetime).unref();
    this.#flow = flow;
    let reason = 'request';
    try {
      const { signal } = flow.controller;
      const response = await this.#track(this.api.begin(signal).catch(async error => {
        if (!error.transient) throw error;
        await sleep(400, undefined, { signal });
        return this.api.begin(signal);
      }));
      reason = 'invalid';
      flow.controller.signal.throwIfAborted();
      flow.ticket = string(response.qrcode, 4096);
      if (!flow.ticket) throw new Error('Missing WeChat ticket');
      const url = trustedWeChatUrl(response.qrcode_img_content);
      if (url.href.length > 2048) throw new Error('Invalid WeChat QR payload');
      reason = 'render';
      Object.assign(flow, await renderBindingQr(url.href));
      flow.controller.signal.throwIfAborted();
      flow.qrAt=Date.now();
      flow.phase = 'waiting';
      flow.base = weChatBase();
      this.#track(this.#pollLogin(flow));
    } catch (error) {
      if (this.#flow === flow) {
        flow.reason = error.transient || error.name === 'TimeoutError' ? 'network' : error.rejected || error.httpStatus ? 'rejected' : reason;
        this.#endFlow(flow, 'failed');
      }
    }
    return this.status();
  }

  verify(id, code) {
    this.status();
    const flow = this.#flow;
    if (flow?.id !== id || flow.phase !== 'verification') throw new ServiceError(409, '微信扫码验证已失效');
    flow.verifying = true;
    flow.phase = 'scanned';
    this.#track(this.#pollLogin(flow, code));
    return this.status();
  }

  recordQrRender(id,result) {
    const flow=this.#flow;
    if (flow?.id===id && flow.phase==='waiting' && !flow.render && ['image','modules','failed'].includes(result)) {
      flow.render=result;
      if (result!=='failed') flow.renderedAt=Date.now();
    }
    return {ok:true};
  }

  cancel(id,source,method) {
    if (this.#flow?.id === id) {
      this.#flow.cancelSource=source;
      this.#flow.closeMethod=method;
      this.#endFlow(this.#flow,'cancelled');
      this.#flow.controller.abort();
      this.#flow = undefined;
    }
    return this.status();
  }

  #endFlow(flow, phase) {
    clearTimeout(flow.timeout);
    const scanned=flow.scanned || phase==='success';
    flow.finish?.(phase,phase==='success'?'confirmed':(flow.verifying || flow.phase==='verification')?'verification':flow.phase?'authorization':'qr',{
      step:scanned?'login_confirm':flow.phase?'await_scan':flow.reason==='render'?'qr_render':'login_start',
      render:flow.render,scanned,failure:flow.reason,qrAt:flow.qrAt,
      qrVisibleMs:flow.renderedAt ? (flow.scannedAt ?? Date.now())-flow.renderedAt : undefined,
      lastState:flow.phase,closeMethod:flow.closeMethod,
      cancelSource:phase==='interrupted'?'runtime_close':flow.cancelSource,
    });
    flow.phase = phase;
    delete flow.qr;
    delete flow.modules;
    delete flow.ticket;
  }

  async #pollLogin(flow, code) {
    const { signal } = flow.controller;
    let failures = 0;
    try {
      while (!signal.aborted && Date.now() < flow.deadline) {
        let result;
        try {
          result = await this.api.login({ base: flow.base, ticket: flow.ticket, code, signal });
        } catch (error) {
          if (signal.aborted) return;
          const timeout = error.name === 'TimeoutError';
          if (!timeout && !error.transient) throw error;
          if (code) { flow.phase = 'verification'; return; }
          if (!timeout) {
            if (++failures > 4) throw error;
            await sleep(500 * failures, undefined, { signal });
          }
          continue;
        }
        signal.throwIfAborted();
        failures = 0;
        code = undefined;
        if (Date.now() >= flow.deadline || result.status === 'expired') break;
        if (result.status === 'confirmed') {
          const owner = string(result.ilink_user_id, 512), token = string(result.bot_token, 8192);
          if (!owner || !token || !string(result.ilink_bot_id, 512)) throw new Error('Incomplete WeChat authorization');
          // An expired session may resume only with the original verified
          // owner and bot. Explicit replacement of a live binding stays isolated.
          const botId = string(result.ilink_bot_id, 512);
          const previous = this.#account;
          const resume = this.#state === 'expired' && previous?.owner === owner &&
            (!previous.botId || previous.botId === botId);
          const account = { id:resume ? previous.id : randomUUID(), botId, userName: displayName(result), owner, token, base: weChatBase(result.baseurl || flow.base), cursor: '', context: '' };
          this.#save(account);
          this.#listener?.abort();
          this.#lastDelivery = undefined;
          this.#account = account;
          this.#endFlow(flow,'success');
          this.#flow = undefined;
          this.#startListener();
          return;
        }
        if (['need_verifycode','scaned_but_redirect','scaned'].includes(result.status)) {
          flow.scanned=true;
          flow.scannedAt ??= Date.now();
        }
        if (result.status === 'need_verifycode') { flow.phase = 'verification'; return; }
        if (result.status === 'scaned_but_redirect' && string(result.redirect_host, 2048)) flow.base = weChatBase(result.redirect_host);
        else if (!['wait', 'scaned'].includes(result.status)) throw new Error('WeChat authorization not confirmed');
        flow.phase = result.status === 'wait' ? 'waiting' : 'scanned';
        await sleep(750, undefined, { signal });
      }
      if (!signal.aborted) this.#endFlow(flow, 'expired');
    } catch (error) {
      if (!signal.aborted) {
        flow.reason = error.transient ? 'network' : 'login';
        this.#endFlow(flow, 'failed');
      }
    }
  }

  #save(account) {
    const tmp = `${this.path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(account), { mode: 0o600, flag: 'wx' });
      renameSync(tmp, this.path);
    } finally { rmSync(tmp, { force: true }); }
  }

  #startListener() {
    const controller = new AbortController();
    this.#listener = controller;
    this.#health = new ChatHealth(this.record);
    this.diagnose?.('wechat.reset');
    const account = this.#account, { signal } = controller;
    this.#state = 'offline';
    const ask = this.askAgent && ((text, options) => this.askAgent(text, { ...options, generation: account.id,
      isCurrent: () => this.#account === account && !signal.aborted }));
    const chat = new WeChatChat(ask, (context, text, onFailure) =>
      this.#send(account, context, text, signal, false, onFailure), signal, this.replyRecovery);
    this.#chat = chat;
    this.#track(this.#listen(account, signal, chat).finally(async () => {
      controller.abort();
      await chat.settle();
    }));
  }

  #expire(account) {
    if (account !== this.#account) return;
    this.#health?.down('expired', Date.now(), 'authorization');
    this.#state = 'expired';
    this.#listener.abort();
    try { this.#save({...account, expired:true}); } catch { /* Remain stopped even on a read-only disk. */ }
  }

  async #listen(account, signal, chat) {
    let connected = false, failures = 0, timeouts = 0;
    while (!signal.aborted) {
      const cycleStart = Date.now();
      let operation = 'wechat_connect';
      try {
        if (!connected) {
          await this.api.connect(account, signal);
          signal.throwIfAborted();
          connected = true;
          this.#health.up();
          this.#state = account.context ? 'ready' : 'waiting_message';
          this.onReady?.('connected');
        }
        operation = 'wechat_poll';
        const result = await this.api.updates(account, signal);
        operation = 'wechat_dispatch';
        signal.throwIfAborted();
        const cursor = string(result.get_updates_buf, 65_536) || account.cursor;
        let context = account.context;
        const privateMessages = [];
        const recent = new Set(account.recent);
        // Use only private messages from the owner confirmed by the QR scan.
        for (const message of Array.isArray(result.msgs) ? result.msgs : []) {
          if (message?.message_type !== 1 || message.from_user_id !== account.owner || message.group_id) continue;
          const replyContext = string(message.context_token, 8192);
          if (!replyContext) continue;
          const id = message.message_id ?? message.client_id;
          if (['string','number'].includes(typeof id) && String(id) && String(id).length <= 128) {
            const key = createHash('sha256').update(account.id+'|'+id).digest('hex');
            if (recent.has(key)) continue;
            recent.add(key);
          } else if (cursor === account.cursor && replyContext === account.context) {
            // Some clients omit the message ID and replay the last update.
            continue;
          }
          context = replyContext;
          privateMessages.push([message, replyContext]);
        }
        if (privateMessages.length || cursor !== account.cursor) {
          // Persist cursor and the bounded replay window together, before dispatch.
          const progress = { context, cursor, replyId:privateMessages.length ? randomUUID() : account.replyId, recent:[...recent].slice(-256) };
          if (privateMessages.length) progress.replyAt=Date.now();
          this.#save({ ...account, ...progress });
          Object.assign(account, progress);
        }
        if (failures) this.diagnose?.('wechat.restored',undefined,operation);
        failures = 0;
        timeouts = 0;
        this.#health.up();
        this.#state = context ? 'ready' : 'waiting_message';
        if (privateMessages.length) this.onReady?.('reply');
        // Advance the provider cursor first, and keep each reply on its inbound route.
        for (const [message, replyContext] of privateMessages) chat.receive(message, replyContext);
        await sleep(750, undefined, { signal });
      } catch (error) {
        if (signal.aborted) return;
        if (error.expired) {
          this.diagnose?.('wechat.session',error,operation);
          this.#expire(account); return;
        }
        // An empty long poll may time out normally. A connect timeout must back off.
        if (error.name === 'TimeoutError' && operation === 'wechat_poll') {
          // Check the connection independently after repeated empty long polls.
          if (++timeouts < 3) continue;
          timeouts = 0;
          try {
            await this.api.connect(account, signal);
            signal.throwIfAborted();
            this.#health.up();
            if (failures) this.diagnose?.('wechat.restored',undefined,'wechat_connect');
            failures = 0;
            continue;
          } catch (probeError) {
            if (signal.aborted) return;
            if (probeError.expired) {
              this.diagnose?.('wechat.session',probeError,'wechat_connect');
              this.#expire(account); return;
            }
            error = probeError;
            operation = 'wechat_connect';
          }
        }
        this.#health.down(error.name === 'TimeoutError' ? 'timeout' : operation);
        this.#state = 'offline';
        connected = false;
        timeouts = 0;
        const delay = reconnectDelay(++failures,Math.random,error);
        this.diagnose?.('wechat.receive', error, operation, delay, Date.now()-cycleStart);
        await sleep(delay, undefined, { signal }).catch(() => {});
      }
    }
  }

  unbind() {
    rmSync(this.path, { force: true });
    this.#listener?.abort();
    this.#account = undefined;
    this.#chat = undefined;
    this.#lastDelivery = undefined;
    this.#state = 'unbound';
    if (this.#flow) this.cancel(this.#flow.id,'unbind');
    return this.status();
  }

  canSend(generation, directReport = false) {
    return !this.#closed && Boolean(generation) && this.generation === generation && !this.#listener?.signal.aborted &&
      (this.#state === 'ready' || (directReport && this.#state === 'waiting_message'));
  }

  async send(generation, text, onFailure, {directReport=false,onAck}={}) {
    if (!this.canSend(generation, directReport)) {
      onFailure?.({notConnected:true,expired:this.#state === 'expired'});
      return false;
    }
    const account = this.#account;
    return this.#send(account, account.context, text, this.#listener.signal, true, onFailure, onAck);
  }

  async #send(account, context, text, signal, report, onFailure, onAck) {
    if (signal.aborted || !this.canSend(account.id, report)) {
      onFailure?.({notConnected:true});
      return false;
    }
    let sent = false;
    try {
      const ack = await this.#track(this.api.send({ ...account, context }, text, signal));
      onAck?.(ack);
      // A valid acknowledgement belongs to this attempt even if the listener
      // was replaced while awaiting the response. Never offer a duplicate resend.
      sent = !signal.aborted || (report && [ack?.ret,ack?.errcode].some(code=>code===0 || code==='0'));
    } catch (error) {
      onFailure?.(error);
      if ((!report || error.expired) && !signal.aborted) this.diagnose?.(error.expired ? 'wechat.session' : 'wechat.send',error,'wechat_send');
      if (!signal.aborted && error.expired) {
        if (report) this.#lastDelivery = 'failed';
        this.#expire(account);
      }
    }
    if (report && !signal.aborted) this.#lastDelivery = sent ? 'sent' : 'failed';
    return sent;
  }

  async close() {
    this.#closed = true;
    this.#listener?.abort();
    if (this.#flow) this.#endFlow(this.#flow,'interrupted');
    this.#flow?.controller.abort();
    await Promise.allSettled(this.#jobs);
  }
}
