import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomInt } from 'node:crypto';
import { agentDeliverySchema } from './agent-delivery.mjs';
import { assertDocumentAvailable, taskDocumentDeletion } from './document-deletion-state.mjs';
import { ServiceError } from './service-error.mjs';
import { isRegisteredFeishuApplication, privateMessageEvent } from './feishu-application.mjs';


const recentFor = 5 * 60_000;
const maxClaims = 512;
const maxPending = 5;
const retryConfirmationMs = 2 * 60_000;
const retryUnavailable = '原任务不可安全重试，请到工作台核对会话状态。';
const reportNames = { daily: '日报', weekly: '周报' };
const agentUnavailable = '暂时无法生成回复。请检查工作台的 DSH 模型配置，或稍后重试。';
const appFields = ['mode', 'appId', 'profile', 'ownerOpenId'];
const sameApp = (a, b) => Boolean(a && b && appFields.every(key => a[key] === b[key]));

function validDate(date) {
  const ms = Date.parse(date);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date;
}
function privateText(event, app, now) {
  if (event?.type !== privateMessageEvent || event.chat_type !== 'p2p' || event.sender_type !== 'user'
    || event.sender_id !== app.ownerOpenId || event.message_type !== 'text' || !/^om_[A-Za-z0-9_-]{1,120}$/.test(event.message_id)
    || !/^\d{13}$/.test(event.create_time) || (event.update_time && event.update_time !== event.create_time)) return null;
  const age = now - Number(event.create_time);
  if (age < -10_000 || age > recentFor || typeof event.content !== 'string' || event.content.length > 4000 || event.content.includes('\0')) return null;
  return event.content.trim() || null;
}
function agentDecision(output) {
  if (typeof output !== 'string' || output.length > 10_000) return null;
  let value;
  try { value = JSON.parse(output); } catch {
    // Ordinary conversation is stored as ordinary text in the shared session.
    // An invalid structured intent never becomes a report operation.
    const text = output.trim();
    return text && text.length <= 4000 && !text.includes('\0') && !text.startsWith('{')
      ? { action: 'reply', text } : null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (value.action === 'read_daily' && (keys.length === 1 || (keys.length === 2 && typeof value.date === 'string' && validDate(value.date)))) {
    return { action: 'read', kind: 'daily', date: value.date };
  }
  if (value.action === 'request_retry' && keys.length === 3 && (value.kind === 'daily' || value.kind === 'weekly')
    && typeof value.date === 'string' && validDate(value.date)) {
    return { action: 'request_retry', kind: value.kind, date: value.date };
  }
  if (value.action === 'confirm_retry' && keys.length === 1) return { action: 'confirm_retry' };
  if (value.action === 'reply' && keys.length === 2 && typeof value.text === 'string' && !value.text.includes('\0')) {
    const text = value.text.trim();
    if (text && text.length <= 4000) return { action: 'reply', text };
  }
  return null;
}
function beijingDate(ms) {
  const date = new Date(ms + 8 * 3600_000);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : null;
}
const briefingDate = task => beijingDate(Date.parse(task.briefing.window?.end));
function belongsTo(task, app, root) {
  return Boolean(root && task.briefing && task.cloudOnly && task.nativeSession && sameApp(task.feishuApp, app)
    && task.feishuRoot?.folderToken === root && task.runs?.length && task.runs.every(run => sameApp(run.feishuApp, app)));
}
export function assertPrivateBriefingScope(service, task) {
  const app = service.binding.applicationSnapshot();
  if (!isRegisteredFeishuApplication(app) || !belongsTo(task, app, service.feishuSettings(app).folderToken)) {
    throw new ServiceError(409, '本次私聊重试的飞书账号、应用或根目录已变化');
  }
  assertDocumentAvailable(service, task);
}
export async function verifyPrivateBriefingScope(service, task) {
  assertPrivateBriefingScope(service, task);
  const app = task.feishuApp;
  const identity = await service.binding.requireBound(app, { allowDeferred: false });
  if (identity.verifyDeferred || identity.openId !== app.ownerOpenId || identity.appId !== app.appId) {
    throw new ServiceError(428, '无法确认本次重试的原飞书账号');
  }
  assertPrivateBriefingScope(service, task);
}
function reportLink(task) {
  const { status, target, url } = task.publication ?? {};
  if (task.status !== 'ready' || status !== 'published' || target !== 'feishu'
      || !agentDeliverySchema.safeParse({ status, url }).success) return null;
  const link = new URL(url);
  return link.origin + link.pathname;
}
function requestKey(app, id) {
  const h = createHash('sha256').update(`feishu-private-report:${app.appId}:${id}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function transient(error) {
  return error?.name === 'TimeoutError' || error?.killed === true ||
    ['FEISHU_CHECK_TIMEOUT','FEISHU_CHECK_NETWORK_ERROR','ETIMEDOUT','ECONNRESET','EAI_AGAIN','ECONNREFUSED','AI_TIMEOUT','UND_ERR_CONNECT_TIMEOUT'].includes(error?.code) ||
    [408,429,500,502,503,504].includes(error?.status);
}

// Only retry read-only stages or an identical send with the original message key.
// Never replay an operation after a workbench command has started.
async function retryStage(fn, { signal, current, retry, limit = 2 }) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    if (!current()) throw new Error('Private conversation changed');
    try { return await fn(attempt); }
    catch (error) {
      if (attempt >= limit || !transient(error) || !current()) throw error;
      retry(attempt + 1);
      await delay(300 * 2 ** attempt, undefined, { signal });
    }
  }
}

export class FeishuPrivateReports {
  constructor(service, { now = Date.now, askAgent, workbench }) {
    if (typeof askAgent !== 'function') throw new TypeError('Private replies require a DSH Agent');
    this.service = service; this.now = now; this.askAgent = askAgent; this.workbench = workbench;
    this.deferred = new Set(); this.pending = new Set(); this.stop = new AbortController();
  }

  handle(event, application) {
    if (this.stop.signal.aborted || !isRegisteredFeishuApplication(application)) return;
    const receivedAt = this.now();
    if (!privateText(event, application, receivedAt)) return;
    const key = requestKey(application, event.message_id);
    if (this.pending.has(key) || this.pending.size >= maxPending) return;
    this.pending.add(key);
    // Keep model work serial, retaining a small queue for normal rapid messages.
    const telemetry = this.service.store.telemetry;
    const trace = telemetry?.begin('feishu');
    telemetry?.step(trace,'receive');
    const work = Promise.resolve(this.active).then(() => this.process(event, application, key, receivedAt,trace)).catch(error => {
      const stage = trace?.steps.at(-1)?.action;
      if (!this.stop.signal.aborted) telemetry?.failure(stage==='verify'?'feishu.identity':stage==='send'?'feishu.send':
        stage==='confirm'?'feishu.unconfirmed':'feishu.command',{attempt:trace?.retries},error,trace);
      this.service.store.runtimeLog('feishu.private_reports.failed', { phase: 'command' }, 'warn');
    }).finally(() => { this.pending.delete(key); });
    this.active = work;
    return work;
  }

  async process(event, app, key, receivedAt,trace) {
    const telemetry=this.service.store.telemetry;
    const step=action=>telemetry?.step(trace,action);
    const options = (phase, current, limit) => ({
      current, limit, signal:this.stop.signal,
      retry: attempt => {
        this.service.store.runtimeLog('feishu.private_reports.retry', { phase, attempt }, 'warn');
        step('retry'); step(phase);
        if (trace) trace.retries = (trace.retries ?? 0) + 1;
      },
    });
    step('verify');
    const service = this.service;
    if (this.stop.signal.aborted || !privateText(event, app, this.now()) || !sameApp(app, service.binding.applicationSnapshot())) return;
    const root = service.feishuSettings(app).folderToken;
    const boundApp = () => !this.stop.signal.aborted && sameApp(app, service.binding.applicationSnapshot());
    const current = () => boundApp() && root === service.feishuSettings(app).folderToken;
    const actionCurrent = this.workbench?.capture(boundApp) ?? current;
    const identity = await retryStage(() => service.binding.requireBound(app, { allowDeferred: false }),
      options('verify', current));
    if (!current() || identity.verifyDeferred || identity.openId !== app.ownerOpenId || identity.appId !== app.appId) return;
    const now = this.now(), input = privateText(event, app, now);
    if (!input || !this.claim(key, now)) return;
    telemetry?.active('feishu_chat','feishu');
    step('command');
    // Workbench confirmations bypass the model. A model decision never grants
    // permission to start a retry; that requires proof from a later owner message.
    let decision, actionReply, cause, deferred;
    const signal = this.stop.signal;
    try {
      const context = { signal, lifetime:signal, defer:result=>{deferred=result;}, isCurrent: actionCurrent, input, channel: 'feishu',
        channelId: JSON.stringify(appFields.map(field => app[field])), messageKey: 'feishu:' + key };
      actionReply = await this.workbench?.confirm?.(context);
      if (actionReply === undefined && current()) {
        let commandStarted = false;
        const resolveCommand = async (command, turnSignal) => {
          commandStarted = true;
          if (!current()) return;
          step("command");
          const combined = AbortSignal.any([signal, turnSignal]);
          actionReply = await this.workbench?.reply(command, { ...context, signal: combined });
          if (actionReply === undefined && current() && !combined.aborted) {
            step('parse');
            const intent = agentDecision(command);
            if (!intent) telemetry?.failure('feishu.parse',{},undefined,trace);
            actionReply = !intent ? agentUnavailable : intent.action === 'reply' ? intent.text
              : this.reportReply(intent, app, root, input, receivedAt);
          }
          return actionReply;
        };
        step('agent');
        const output = await retryStage(() => this.askAgent(input, beijingDate(now), {
          signal, app, root, isCurrent: current, workbench: Boolean(this.workbench), resolveCommand,
        }), options('agent', () => !commandStarted && current(), 1));
        step('command');
        if (actionReply === undefined && current()) actionReply = await this.workbench?.reply(output, context);
        if (actionReply === undefined) { step('parse'); decision = agentDecision(output); }
      }
      if (actionReply !== undefined) decision = { action: 'reply', text: actionReply };
    }
    catch (error) {
      cause = error;
      if (actionReply !== undefined) decision = { action:'reply', text:actionReply };
    }
    const replyCurrent = actionReply === undefined ? current : actionCurrent;
    if (!replyCurrent()) return;
    if (!decision) {
      const stage=trace?.steps.at(-1)?.action;
      telemetry?.failure(stage==='command'?'feishu.command':stage==='agent'?'feishu.agent':'feishu.parse',{attempt:trace?.retries},cause,trace);
      step('fallback');
      service.store.runtimeLog('feishu.private_reports.failed', { phase: 'agent' }, 'warn');
      decision = { action: 'reply', text: agentUnavailable };
    }
    const text = decision.action === 'reply' ? decision.text : this.reportReply(decision, app, root, input, receivedAt);
    if (!replyCurrent()) return;
    const send = async text => {
      if (!text || !replyCurrent()) return;
      step('send');
      const args = ['im', '+messages-send', '--as', 'bot', '--user-id', app.ownerOpenId,
        '--text', text, '--idempotency-key', key];
      await retryStage(async () => {
        const result = await service.binding.json(args, app);
        if (result?.ok !== true) {
          step('confirm');
          throw Object.assign(new Error('private report reply not confirmed'), { status:result?.status });
        }
      }, options('send', replyCurrent));
      step('sent');
    };
    if (deferred) {
      const delivery = deferred.then(send).catch(error=>{
        if (!signal.aborted) telemetry?.failure('feishu.send',{},error,trace);
      }).finally(()=>this.deferred.delete(delivery));
      this.deferred.add(delivery);
      return;
    }
    await send(text);
    if (trace?.steps.some(s=>s.action==='fallback')) telemetry?.fallback(trace);
  }

  reportReply(action, app, root, input, receivedAt) {
    if (!root) return '工作台尚未确认飞书根目录。请在工作台设置目录后再试。';
    if (action.action === 'confirm_retry') return this.confirmRetry(input, app, root, receivedAt);
    const matches = this.matchingReports(action, app, root);
    if (action.action === 'read') return this.list(matches);
    if (matches.length !== 1) return '未找到唯一可重试的原任务，请到工作台核对。';
    const [task] = matches;
    if (!this.canRetry(task)) return retryUnavailable;
    const code = String(randomInt(100_000, 1_000_000)), issuedAt = this.now();
    this.pendingRetry = { code, app, root, taskId: task.id, terminalId: task.terminalId,
      kind: action.kind, date: action.date, issuedAt };
    return `确认重试北京时间 ${action.date} 的公司${reportNames[action.kind]}？请在 2 分钟内单独回复确认码 ${code}。不回复不会执行。`;
  }

  matchingReports({ kind, date }, app, root) {
    // Only use tasks recorded by this instance with an explicit owner, root and
    // same-identity run history. Imported links and legacy unscoped tasks stay local.
    return this.service.store.list().filter(task => task.briefing?.kind === kind && belongsTo(task, app, root)
      && !taskDocumentDeletion(this.service.store, task) && (!date || briefingDate(task) === date));
  }

  claim(key, now) {
    const store = this.service.store;
    const entries = (store.setting('feishu-private-report-receipts') ?? []).filter(entry => now - entry.at <= recentFor + 10_000);
    if (entries.some(entry => entry.key === key) || entries.length >= maxClaims) return false;
    // Claim before any mutation. A crash may require sending a new message;
    // replay after restart must not schedule a second retry.
    store.saveSetting('feishu-private-report-receipts', [...entries, { key, at: now }]);
    return true;
  }

  list(tasks) {
    const items = tasks.map(task => ({ date: briefingDate(task), url: reportLink(task) }))
      .filter(item => item.date && item.url).sort((a, b) => b.date.localeCompare(a.date));
    const seen = new Set();
    const unique = items.filter(item => !seen.has(item.url) && seen.add(item.url));
    return unique.slice(0, 5).map(item => `公司追踪日报 · ${item.date}\n${item.url}`).join('\n\n')
      || '未找到当前工作台、目录和飞书账号下的已发布公司日报。';
  }

  canRetry(task) {
    const service = this.service;
    const original = task.terminalId && service.store.terminal(task.terminalId);
    const last = task.runs.at(-1);
    return task.status === 'failed' && task.publication?.status !== 'published' && task.nativeSessionId
      && original?.agent === 'dsh-native' && original.taskId === task.id && original.sessionId === task.nativeSessionId
      && last?.sessionId === original.sessionId && last.terminalId === original.id
      && !original.workspaceBindingError && original.activity === 'waiting_input' && service.nativeSessions?.ownsBoundSession(task.nativeSessionId)
      && !service.active.has(task.id) && !service.queue.some(job => job.id === task.id)
      && (!task.queuedSave || (service.queuedSaves && task.queuedSave.ownerOpenId === task.feishuApp.ownerOpenId
        && task.queuedSave.appId === task.feishuApp.appId));
  }

  confirmRetry(input, app, root, receivedAt) {
    const pending = this.pendingRetry;
    // Apply the deadline to inbound delivery, not to completion of the Agent turn.
    if (!pending || receivedAt >= pending.issuedAt + retryConfirmationMs || pending.root !== root || !sameApp(pending.app, app)) {
      this.pendingRetry = undefined;
      return '没有可确认的重试。请重新告诉我需要重试哪份报告。';
    }
    // Only a later owner message containing the one-use code alone authorizes a retry.
    if (!(receivedAt >= pending.issuedAt) || input !== pending.code) return '未执行重试。确认时请单独发送机器人给出的确认码。';
    this.pendingRetry = undefined;
    const matches = this.matchingReports(pending, app, root);
    if (matches.length !== 1 || matches[0].id !== pending.taskId) return '未找到唯一可重试的原任务，请到工作台核对。';
    const service = this.service, [task] = matches;
    if (task.terminalId !== pending.terminalId || !this.canRetry(task)) return retryUnavailable;
    try {
      service.retry(task.id, 'research', { privateBriefing: true });
      return '已提交原报告任务重试。完成后会按原绑定发送通知。';
    } catch { return '未提交重试，请到工作台检查原任务状态。'; }
  }

  async close() { this.stop.abort(); await this.active; await Promise.allSettled(this.deferred); }
}
