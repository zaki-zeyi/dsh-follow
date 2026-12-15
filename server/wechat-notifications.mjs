import { reportKind } from './health-metrics.mjs';
import { ServiceError } from './service-error.mjs';
import { isNewReport } from './new-reports.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { agentDeliverySchema } from './agent-delivery.mjs';
import { assertDocumentAvailable, canonicalDocumentUrl, documentScope, documentDeletionState } from './document-deletion-state.mjs';
import { assertTopicAvailable, TOPIC_DIGEST_FOLDER } from './topics.mjs';
import { topicTotalTitle } from './topic-defaults.mjs';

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

function documentsFor(task) {
  const { publication } = task;
  if (task.topicDigest || task.status !== 'ready' ||
      publication?.target !== 'feishu' || publication.status !== 'published') return [];
  const total = task.topic?.workflowVersion === 468
    ? task.topicLibrary?.totalTitle ?? topicTotalTitle(task.topic.question) : undefined;
  return (task.industry ? (publication.companies ?? []).map(({ name, url }) => ({ title: name, url })) : [{
    title: task.analysisReport?.title ?? (!task.topic?.window ? total : undefined) ?? task.report?.title ?? task.direction,
    url: publication.url,
  },
  ...(task.internal && publication.minutesUrl ? [{ title: `会议纪要 · ${publication.sourceTitle || task.direction}`, url: publication.minutesUrl }] : [])]);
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
    const s = this.service, app = s.binding?.applicationSnapshot?.();
    if (task.feishuApp && ['mode','profile','appId','ownerOpenId'].some(k => task.feishuApp[k] !== app?.[k])) return false;
    if (task.feishuRoot && s.feishuSettings &&
        documentScope(task.feishuRoot, task.feishuApp) !== documentScope(s.feishuSettings(), app)) return false;
    assertDocumentAvailable(s, task);
    if (task.topic) assertTopicAvailable(s, task.topic, task.feishuRoot, task.feishuApp);
    return !documentDeletionState(s.store, task.feishuRoot, task.feishuApp, url);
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
      if (guard?.() === false) return;
      const online = this.binding.canSend(generation);
      if (!online && this.binding.generation !== generation) return;
      // Claim synchronously. If interrupted after this commit, the outcome stays unknown.
      row = store.transaction(() => {
        const old = store.setting(key);
        if (previous?.status === 'missing') {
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
    this.active.add(key);
    try {
      let sent = false, error;
      try { sent = await this.binding.send(generation, message.text, e => { error = e; }); }
      catch (cause) { error = cause; }
      const details = sent ? {} : failureDetails(error);
      const delay = delays[row.attempt];
      const status = sent ? 'sent' : !(error?.rejected || error?.notConnected) ? 'unknown'
        : delay && !error.expired ? 'retrying' : 'failed';
      store.saveSetting(key, { ...row, status, ...details, version:randomUUID(),
        retryAt:status === 'retrying' ? this.now() + delay : undefined });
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
      for (const {title,url} of documentsFor(task)) {
        if (!url || (urls && !urls.has(canonicalDocumentUrl(url))) || !isNewReport(task,url)) continue;
        const guard = () => {
          const current = s.store.get(task.id);
          return Boolean(current) && current.wechatGeneration === task.wechatGeneration &&
            documentsFor(current).some(d=>d.url===url) && isNewReport(current,url) && this.available(current,url);
        };
        try { if (!this.available(task,url)) continue; } catch { continue; }
        yield { generation:task.wechatGeneration, event:'report', title, url, guard, task,
          feishu:task.notification?.status ?? (task.industry ? 'unused' : 'none') };
      }
    }
    const digest = s.topicDigest;
    if (!digest) return;
    const { scope } = digest.context();
    for (const [date,day] of Object.entries(digest.days(scope))) {
      if (!day.url || day.reused || (urls && !urls.has(canonicalDocumentUrl(day.url)))) continue;
      const task = day.taskId && s.store.get(day.taskId);
      const generation = day.wechatGeneration ?? task?.wechatGeneration;
      const guard = () => {
        digest.assertCurrent(scope);
        return digest.days(scope)[date]?.url === day.url && (!task || this.available(task,day.url));
      };
      try { if (!guard()) continue; } catch { continue; }
      yield { generation, event:'digest:'+scope+':'+date, title:TOPIC_DIGEST_FOLDER+' · '+date, url:day.url, guard, task,
        feishu:day.sent ? 'sent' : day.retryAt ? 'failed' : 'sending' };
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
      const version = row?.version ?? row?.attemptedAt ?? (missing && generation
        ? createHash('sha256').update(route+key).digest('hex') : undefined);
      const status = this.active.has(key) ? 'sending' : row?.status ??
        (row ? 'unknown' : missing ? 'missing' : 'none');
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
      result.set(link, { link, feishu, wechat:status, version, connected,
        recipientLabel:status === 'missing' && connected ? this.binding.status?.().userName : undefined,
        code:row?.errcode || row?.ret || (row?.httpStatus >= 400 ? row.httpStatus : undefined), reason:row?.code });
    }
    return [...result.values()];
  }

  async review(url, version, action) {
    const item = [...this.records(new Set([canonicalDocumentUrl(url)]))].find(r => r.version === version);
    if (item && (['unknown','failed'].includes(item.status) || (item.status === 'missing' && action === 'resend'))) {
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
    const due = row => row.status === 'pending' || (row.status === 'retrying' && row.retryAt <= this.now());
    if (!this.service.store.db.prepare("SELECT 1 FROM settings WHERE key GLOB 'wechat-attempt:*' AND (json_extract(body,'$.status')='pending' OR json_extract(body,'$.retryAt')<=?) LIMIT 1").get(this.now())) return;
    this.recovery = (async () => {
      for (const item of this.records()) {
        const {generation,event,title,url,guard,task,row} = item;
        if (!row || !due(row) || !this.binding.canSend(generation)) continue;
        await this.send(generation,event,title,url,guard,task,item);
      }
    })();
    try { await this.recovery; } finally { this.recovery = undefined; }
  }
}
