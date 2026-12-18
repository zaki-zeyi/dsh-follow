import { TOPIC_DIGEST_FOLDER } from './topics.mjs';
import { reportKind } from './health-metrics.mjs';
import { ServiceError } from './service-error.mjs';
import { isNewReport } from './new-reports.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { agentDeliverySchema } from './agent-delivery.mjs';
import { canonicalDocumentUrl } from './document-deletion-state.mjs';
import { documentsFor, documentAvailable } from './report-documents.mjs';

function reportMessage(title, url) {
  if (typeof title !== 'string' || !agentDeliverySchema.safeParse({ status: 'published', url }).success) return;
  const { origin, pathname } = new URL(url);
  const link = origin + pathname.replace(/\/$/, '');
  const label = title.replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim();
  if (!label || link.length > 1400) return;
  return { link, text: `${label.slice(0, 300)}\n${link}` };
}

const delays = [30_000, 120_000, 600_000];
const attemptKey = (generation, event, link) =>
  `wechat-attempt:${createHash('sha256').update(JSON.stringify([generation, event, link])).digest('hex')}`;

// A bare iLink -2 can also mean that the prior conversation context expired.
// In both cases wait for a new direct message from the original account.
function needsReply(row) {
  return row?.code === 'rejected' && (row.errcode || row.ret) === -2;
}

function failureDetails(error) {
  const code = error?.expired ? 'expired' : error?.rejected ? 'rejected'
    : error?.name === 'TimeoutError' ? 'timeout' : error?.transient ? 'network' : 'unconfirmed';
  const details = { code };
  for (const field of ['ret','errcode','httpStatus']) {
    if (Number.isInteger(error?.[field]) && Math.abs(error[field]) < 1e10) details[field] = error[field];
  }
  return details;
}

export class WeChatNotifications {
  constructor(service, binding, now = Date.now) {
    this.service = service;
    this.binding = binding;
    this.now = now;
    this.active = new Set();
  }

  start() {
    const check = () => { void this.recover().catch(() => {}); };
    this.binding.onReady = check;
    this.timer = setInterval(check, 15_000).unref();
    check();
  }

  async close() {
    clearInterval(this.timer);
    this.binding.onReady = undefined;
    await this.recovery;
  }

  available(task, url) {
    return documentAvailable(this.service,task,url);
  }

  async report(task, documents) {
    const defaults = documentsFor(task);
    if (!defaults.length) return;
    if (!task.wechatGeneration) {
      this.service.store.runtimeLog('wechat.notification.skipped', { code:'NO_BINDING_SNAPSHOT',status:'skipped' });
      return;
    }
    // Register every document before yielding, including when the listener is offline.
    await Promise.all((documents ?? defaults).filter(d => isNewReport(task, d.url)).map(({title,url}) =>
      this.send(task.wechatGeneration, 'report', title, url, () => this.available(task, url), task)));
  }

  async send(generation, event, title, url, guard, task, previous, manual = false) {
    const message = reportMessage(title, url);
    if (!generation || !message || this.service.closed) return;
    const { store } = this.service, key = attemptKey(generation, event, message.link);
    if (this.active.has(key)) return;
    let row;
    try {
      if (!previous && store.setting(key)) return;
      if (guard?.() === false) return;
      const online = this.binding.canSend(generation);
      if (!online && this.binding.generation !== generation) return;
      // Claim synchronously. If interrupted after this commit, the outcome stays unknown.
      row = store.transaction(() => {
        const old = store.setting(key);
        if (previous?.status === 'skipped') {
          if (!manual || !online || old || generation !== task?.wechatGeneration) return;
        } else if (previous?.status === 'missing') {
          if (!manual || !online || old || !previous.route || store.setting(previous.route)) return;
          // The user approved only this document and this binding, not the entire task.
          store.saveSetting(previous.route, { generation });
        } else if (previous ? !old || previous.version !== (old.version ?? old.attemptedAt) : old) return;
        if (!online) {
          if (!old) store.saveSetting(key, { status:'pending', version:randomUUID() });
          return;
        }
        return store.saveSetting(key, { status:'unknown', version:randomUUID(),
          attempt:manual ? 0 : (old?.attempt ?? -1) + 1, attemptedAt:new Date(this.now()).toISOString() });
      });
    } catch { return; }
    if (!row) return;
    const replyId = this.binding.replyId;
    this.active.add(key);
    try {
      let sent = false, error;
      try { sent = await this.binding.send(generation, message.text, e => { error = e; }); }
      catch (cause) { error = cause; }
      const details = sent ? {} : failureDetails(error);
      const wait = needsReply(details);
      const delay = !wait && delays[row.attempt];
      const status = sent ? 'sent' : !(error?.rejected || error?.notConnected) ? 'unknown'
        : delay && !error.expired ? 'retrying' : 'failed';
      store.saveSetting(key, { ...row, status, ...details, version:randomUUID(),
        retryAt:status === 'retrying' ? this.now() + delay : undefined });
      if (wait && replyId && replyId === this.binding.replyId) store.saveSetting('wechat-blocked-reply:'+generation, replyId);
      if (wait && replyId !== this.binding.replyId) {
        // A new reply raced the old send. The first scan saw only "sending".
        this.scannedReply = undefined;
        queueMicrotask(() => void this.recover().catch(() => {}));
      }
      const source = task ?? (event.startsWith('digest:') ? {topicDigest:true} : undefined);
      store.telemetry?.push?.('wechat',sent,key,source);
      store.runtimeLog(sent ? 'wechat.notification.sent' : 'wechat.notification.failed',
        { ...details, reportKind:reportKind(source ?? {}), attempt:row.attempt, status:sent ? 'completed' : status }, sent ? 'info' : 'warn');
      return true;
    } finally { this.active.delete(key); }
  }

  // Only reconstruct links from the current workspace. The browser cannot supply a recipient or message.
  *entries(urls) {
    const s = this.service;
    for (const task of s.store.list()) {
      const manualLinks = s.missedCompanyLinks?.get(task.id);
      for (const {title,url,separate,manualOnly} of documentsFor(task,manualLinks)) {
        if (!url || (urls && !urls.has(canonicalDocumentUrl(url)))) continue;
        const guard = () => {
          const current = s.store.get(task.id);
          return Boolean(current) && current.wechatGeneration === task.wechatGeneration &&
            documentsFor(current,s.missedCompanyLinks?.get(task.id)).some(d=>d.url===url) && this.available(current,url);
        };
        try { if (!this.available(task,url)) continue; } catch { continue; }
        const notice = separate && s.documentNotifications ? s.documentNotifications.record(task.id,url) : task.notification;
        yield { generation:task.wechatGeneration, event:'report', title, url, guard, task, manualOnly,
          feishu:notice?.status ?? (manualOnly ? 'skipped' : 'none'), notice,
          feishuTaskId:separate && s.documentNotifications ? task.id : undefined };
      }
    }
    yield* this.digestEntries(urls);
  }

  async inspectDigest(date) {
    for (const item of this.digestEntries(undefined,date)) {
      const {generation,event,title,url,guard,task} = item;
      await this.send(generation,event,title,url,guard,task);
    }
  }

  *digestEntries(urls, today) {
    const s = this.service, digest = s.topicDigest;
    if (!digest) return;
    const { scope } = digest.context();
    for (const [date,day] of Object.entries(digest.days(scope))) {
      if ((today && date !== today) || !day.url || day.reused || (urls && !urls.has(canonicalDocumentUrl(day.url)))) continue;
      const task = day.taskId && s.store.get(day.taskId);
      const generation = day.wechatGeneration ?? task?.wechatGeneration;
      const guard = () => {
        digest.assertCurrent(scope);
        return digest.days(scope)[date]?.url === day.url && (!task || this.available(task,day.url));
      };
      try { if (!guard()) continue; } catch { continue; }
      yield { generation, event:'digest:'+scope+':'+date, title:TOPIC_DIGEST_FOLDER+' · '+date, url:day.url, guard, task,
        notice:day.notification, feishu:day.sent ? 'sent' : day.notification?.status ?? (day.retryAt ? 'failed' : 'sending') };
    }
  }

  *records(urls) {
    for (const entry of this.entries(urls)) {
      const { event, url, task } = entry;
      const link = canonicalDocumentUrl(url);
      // Older runtimes did not capture WeChat at task creation. Never infer a
      // recipient automatically. Bind the confirmation to the displayed account.
      const route = !entry.generation && 'wechat-route:'+attemptKey(task?.id,event,link);
      const approved = route && this.service.store.setting(route)?.generation;
      const generation = entry.generation || approved || this.binding.generation;
      const key = attemptKey(generation,event,link);
      const row = generation && this.service.store.setting(key);
      const missing = !entry.generation && !approved;
      const skipped = entry.manualOnly && entry.generation && !row;
      const version = row?.version ?? row?.attemptedAt ?? ((missing || skipped) && generation
        ? createHash('sha256').update((route || task.id)+key).digest('hex') : undefined);
      const status = this.active.has(key) ? 'sending' : row?.status === 'retrying' && needsReply(row) ? 'failed' : row?.status ??
        (row ? 'unknown' : missing ? 'missing' : skipped ? 'skipped' : 'none');
      yield { ...entry, generation, route, row, status, version };
    }
  }

  statuses(urls) {
    const result = new Map();
    for (const item of this.records(new Set(urls.map(canonicalDocumentUrl)))) {
      const {url, feishu, status, version, generation, row} = item;
      const link = canonicalDocumentUrl(url);
      if (result.has(link) && (result.get(link).wechat !== 'none' || !row)) continue;
      const connected = this.binding.canSend(generation);
      const notice = item.notice;
      result.set(link, { link, feishu, wechat:status, version, connected,
        ...(notice?.status === 'failed' ? {feishuDetail:{
          code:notice.diagnostic?.code, reason:notice.error, retryCount:notice.retryCount,
          retryAt:notice.retryAt, review:notice.review,
        }} : {}),
        ...(status === 'failed' && needsReply(row) ? {awaitingReply:true} : {}),
        ...(item.feishuTaskId ? {feishuTaskId:item.feishuTaskId} : {}),
        recipientLabel:status === 'missing' && connected ? this.binding.status?.().userName : undefined,
        code:row?.errcode || row?.ret || (row?.httpStatus >= 400 ? row.httpStatus : undefined), reason:row?.code });
    }
    return [...result.values()];
  }

  async review(url, version, action) {
    const item = [...this.records(new Set([canonicalDocumentUrl(url)]))].find(r => r.version === version);
    if (item && (['unknown','failed'].includes(item.status) || (['missing','skipped'].includes(item.status) && action === 'resend'))) {
      const { generation,event,title,guard,task,row } = item;
      if (action === 'received') {
        const key = attemptKey(generation,event,canonicalDocumentUrl(item.url));
        this.service.store.transaction(() => {
          const old = this.service.store.setting(key);
          if ((old?.version ?? old?.attemptedAt) !== version) throw new ServiceError(409,'推送状态已变化，请刷新');
          this.service.store.saveSetting(key,{...row,status:'confirmed',version:randomUUID()});
        });
        return { ok:true };
      }
      if (action === 'resend' && await this.send(generation,event,title,item.url,guard,task,item,true)) return { ok:true };
    }
    throw new ServiceError(409,'推送状态或绑定已变化，请刷新后核对');
  }

  async recover() {
    if (this.recovery || !this.binding.canSend(this.binding.generation)) return;
    const {replyId, generation:owner} = this.binding;
    const fresh = replyId && this.scannedReply !== replyId;
    const blocked = () => this.service.store.setting('wechat-blocked-reply:'+owner) === replyId;
    if (!fresh && !this.service.store.db.prepare("SELECT 1 FROM settings WHERE key GLOB 'wechat-attempt:*' AND (json_extract(body,'$.status')='pending' OR json_extract(body,'$.retryAt')<=?) LIMIT 1").get(this.now())) return;
    this.scannedReply = replyId;
    this.recovery = (async () => {
      for (const item of this.records()) {
        const {generation,event,title,url,guard,task,row} = item;
        if (this.service.closed || this.binding.generation !== owner || this.binding.replyId !== replyId) break;
        if (!row || !this.binding.canSend(generation)) continue;
        const waiting = needsReply(row) && ['failed','retrying'].includes(row.status);
        if (waiting) {
          if (!fresh || blocked()) continue;
        } else if (row.status !== 'pending' && !(row.status === 'retrying' && row.retryAt <= this.now())) continue;
        await this.send(generation,event,title,url,guard,task,item,waiting);
      }
    })();
    try { await this.recovery; } finally { this.recovery = undefined; }
    if (!this.service.closed && this.binding.replyId && this.binding.replyId !== this.scannedReply) await this.recover();
  }
}
