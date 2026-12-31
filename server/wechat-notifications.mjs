import { notificationDelays as delays } from './retry-policy.mjs';
import { TOPIC_DIGEST_FOLDER } from './topics.mjs';
import { networkFields } from './diagnostic-fields.mjs';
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
    const check = trigger => { void this.recover(trigger).catch(() => {}); };
    this.binding.onReady = trigger => { try { this.guide('activated'); } catch { /* Optional guidance. */ } check(trigger); };
    this.timer = setInterval(check, 15_000,'timer').unref();
    check('startup');
  }

  showGuide() {
    const id=this.binding.generation;
    const last=this.service.store.setting?.('wechat-private-guide');
    return !!id && this.binding.status?.().state==='waiting_message' && !this.awaitingReply(id) &&
      !(last?.id===id && last.skipped);
  }

  guide(action) {
    const id=this.binding.generation;
    if (!id || this.service.closed) return;
    const store=this.service.store, old=store.setting('wechat-private-guide');
    const row=old?.id===id?old:{id,at:this.now()};
    if (row[action]) return;
    if (action==='activated') {
      if (!row.shown || !this.binding.hasContext) return;
    } else if (!this.showGuide()) return;
    store.saveSetting('wechat-private-guide',{...row,[action]:true});
    store.telemetry?.wechatGuide?.(id,action,this.now()-row.at);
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

  awaitingReply(generation) {
    return this.service.store.setting('wechat-blocked-reply:'+generation) === (this.binding.replyId || 'no-context');
  }

  canDeliver(generation) {
    return !this.service.offline?.() && this.binding.canSend(generation,true) && !this.awaitingReply(generation);
  }

  waitingFor(generation) {
    if (this.binding.generation !== generation) return 'binding';
    if (this.service.offline?.()) return 'network';
    const state = this.binding.status?.().state;
    return state === 'expired' ? 'authorization' : this.awaitingReply(generation) ? 'reply' : 'network';
  }

  // An in-flight send can defer other reports before its rejection
  // is known. Mark only unsent, current-account entries, once per wait.
  markReplyQueue(owner) {
    const {store}=this.service;
    try {
      const pending=this.pendingSummary()?.pending;
      if (!pending) return;
      for (const {generation,row,event,url,task} of this.records()) {
        if (generation!==owner || row?.status!=='pending' || row.paused==='reply') continue;
        const key=attemptKey(owner,event,canonicalDocumentUrl(url));
        if (store.setting(key)?.version!==row.version) continue;
        const queuedAt=row.queuedAt ?? this.now();
        store.saveSetting(key,{...row,paused:'reply',queuedAt,version:randomUUID()});
        store.telemetry?.retryStatus?.('wechat',key,task ?? {topicDigest:true},{
          state:'reply',attempts:row.attempt ?? 0,hasContext:this.binding.hasContext,
          pending,queueMs:this.now()-queuedAt,replyReason:'prior_rejection'});
      }
    } catch { /* Deferred reports stay recoverable even if diagnostics fail. */ }
  }

  async send(generation, event, title, url, guard, task, previous, manual = false, trigger) {
    const message = reportMessage(title, url);
    if (!generation || !message || this.service.closed) return;
    const { store } = this.service, key = attemptKey(generation, event, message.link);
    const source = task ?? (event.startsWith('digest:') ? {topicDigest:true} : undefined);
    const hasContext=this.binding.hasContext;
    let transport;
    const queuedAt=previous?.row?.queuedAt ?? this.now();
    const metric = (state,attempts,replyReason) => {
      try {
        if (!store.telemetry?.retryStatus) return;
        const current=this.binding.generation===generation;
        store.telemetry.retryStatus('wechat',key,source,{state,attempts,hasContext,replyReason,transport,manual:manual && !needsReply(previous?.row),
          recoveryTrigger:trigger ?? (manual?'manual':undefined),
          queueMs:previous?.row?.queuedAt!=null || ['reply','network','authorization','waiting'].includes(state) ? this.now()-queuedAt : undefined,
          replyAge:current && this.binding.replyAt ? this.now()-this.binding.replyAt : undefined,
          pending:current && state==='reply' ? this.pendingSummary()?.pending : undefined});
      } catch { /* A diagnostic read cannot change delivery. */ }
    };
    if (this.active.has(key)) return;
    let row;
    try {
      if (!previous && store.setting(key)) return;
      if (guard?.() === false) return;
      const online = this.canDeliver(generation);
      if (manual && this.sendingGeneration===generation) return;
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
        // Even a previously accepted conversation can reach its limit mid-batch.
        // Persist deferred links before yielding, but never claim them as sent.
        if (!online || this.sendingGeneration===generation) {
          if (online) {
            if (!old) {
              store.saveSetting(key,{status:'pending',queuedAt,version:randomUUID()});
              this.deferredGeneration=generation;
            }
            return;
          }
          const paused = this.waitingFor(generation);
          if (!old) store.saveSetting(key, { status:'pending', paused, queuedAt, version:randomUUID() });
          metric(paused,old?.attempt ?? 0,paused==='reply' ?
            needsReply(old)?'current_rejected':'prior_rejection' : undefined);
          return;
        }
        return store.saveSetting(key, { status:'unknown', queuedAt:previous?.row?.queuedAt, version:randomUUID(),
          attempt:manual ? 0 : (old?.attempt ?? -1) + 1, attemptedAt:new Date(this.now()).toISOString() });
      });
    } catch { return; }
    if (!row) return;
    const replyId = this.binding.replyId;
    let scanPending=true;
    this.active.add(key);
    this.sendingGeneration=generation;
    if (this.wave?.generation!==generation || this.wave.replyId!==replyId)
      this.wave={generation,replyId,sent:0};
    const wave=this.wave;
    try {
      let sent = false, error, ack;
      const started=this.now();
      try { sent = await this.binding.send(generation, message.text, e => { error = e; },
        {directReport:true,onAck:result=>{ack=result;}}); }
      catch (cause) { error = cause; }
      const ackState=sent ? (ack?.ret!=null || ack?.errcode!=null?'confirmed':'implicit') :
        error?.ackState ?? (error?.rejected?'rejected':error?.name==='TimeoutError'?'timeout':
          error?.name==='AbortError'?'aborted':'unconfirmed');
      let networkCode, connection;
      try {
        if (error) networkCode=networkFields(error).network_error_code;
        connection=this.binding.generation!==generation?'replaced':this.service.closed?'closed':
          this.binding.canSend(generation,true)?'connected':'disconnected';
      } catch { /* Diagnostics must not prevent saving a confirmed delivery. */ }
      transport={priorSent:wave.sent,ackState,elapsed:this.now()-started,httpStatus:error?.httpStatus,
        networkCode,connection,responseType:error?.responseType,parseState:error?.parseState,
        stage:sent?'acknowledged':error?.sendStage ?? (error?.httpStatus || error?.rejected ? 'ack_check' :
          error?.notConnected?'not_connected':error?'request':'before_request')};
      if (!sent && (error?.notConnected || error?.expired)) {
        // A disconnected transport never sent this attempt. Restore the
        // previous counter, including the distinction between 0 and unsent.
        scanPending=false;
        const paused = error.expired ? 'authorization' : 'network';
        const attempt = manual ? undefined : previous?.row?.attempt;
        store.saveSetting(key,{status:'pending',paused,attempt,queuedAt,version:randomUUID()});
        metric(paused,attempt ?? 0);
        return true;
      }
      if (sent) wave.sent++;
      const details = sent ? {} : failureDetails(error);
      const wait = needsReply(details);
      if (wait) {
        transport.rejectionContext=hasContext===false ? 'direct' : hasContext===true ? 'with_context' : 'unknown';
        transport.afterReply=needsReply(previous?.row) || previous?.row?.paused==='reply';
      }
      const delay = !wait && delays[row.attempt];
      const status = sent ? 'sent' : !error?.rejected ? 'unknown' : delay ? 'retrying' : 'failed';
      store.saveSetting(key, { ...row, status, ...details, version:randomUUID(),
        queuedAt:wait || status==='retrying' || (!sent && previous?.row?.queuedAt!=null) ? queuedAt : undefined,
        retryAt:status === 'retrying' ? this.now() + delay : undefined });
      const blocked=wait && generation===this.binding.generation && replyId===this.binding.replyId;
      if (blocked) store.saveSetting('wechat-blocked-reply:'+generation, replyId || 'no-context');
      if (wait && replyId !== this.binding.replyId) {
        // A new reply raced the old send. The first scan saw only "sending".
        this.scannedReply = undefined;
        queueMicrotask(() => void this.recover('reply').catch(() => {}));
      }
      metric(sent ? 'success' : wait ? 'reply' : status === 'unknown' ? 'unknown' :
        status === 'retrying' ? 'waiting' : 'exhausted',row.attempt,wait?'current_rejected':undefined);
      if (blocked) this.markReplyQueue(generation);
      store.telemetry?.push?.('wechat',sent,key,source,{hasContext, result:status,
        ret:ack?.ret ?? details.ret,errcode:ack?.errcode ?? details.errcode,
        ...transport,
        afterReply:needsReply(previous?.row) || previous?.row?.paused==='reply'});
      store.runtimeLog(sent ? 'wechat.notification.sent' : 'wechat.notification.failed',
        { ...details, transport, deliveryKey:key, reportKind:reportKind(source ?? {}), attempt:row.attempt, status:sent ? 'completed' : status }, sent ? 'info' : 'warn');
      return true;
    } finally {
      this.active.delete(key);
      if (this.sendingGeneration===generation) {
        this.sendingGeneration=undefined;
        if (!this.recovery && !this.service.closed && scanPending &&
            (this.deferredGeneration===generation || replyId!==this.binding.replyId)) {
          this.deferredGeneration=undefined;
          queueMicrotask(()=>void this.recover(replyId!==this.binding.replyId?'reply':'timer').catch(()=>{}));
        }
      }
    }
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

  pendingSummary(detailed=false) {
    const owner=this.binding.generation;
    if (!owner || !this.service.store.db.prepare(`SELECT 1 FROM settings WHERE key GLOB 'wechat-attempt:*'
      AND (json_extract(body,'$.status') IN ('pending','retrying') OR
        (json_extract(body,'$.status')='failed' AND json_extract(body,'$.code')='rejected'
         AND (json_extract(body,'$.ret')=-2 OR json_extract(body,'$.errcode')=-2))) LIMIT 1`).get()) return;
    const pending=new Set(), reply=new Set(), rejected=new Set();
    let oldest=this.now();
    const expired=this.binding.status?.()?.state==='expired';
    for (const {generation,row,url,event} of this.records()) {
      if (generation!==owner || !row) continue;
      const waiting=needsReply(row) && ['failed','retrying'].includes(row.status);
      if (!waiting && !['pending','retrying'].includes(row.status)) continue;
      const key=attemptKey(owner,event,canonicalDocumentUrl(url));
      pending.add(key);
      if (Number.isSafeInteger(row.queuedAt)) oldest=Math.min(oldest,row.queuedAt);
      if (!expired && this.awaitingReply(owner)) {
        reply.add(key);
        if (waiting) rejected.add(key);
      } else if (!expired && waiting && !this.binding.replyId) reply.add(key);
    }
    if (pending.size) return {pending:pending.size,waitingReply:reply.size,
      ...(detailed && reply.size ? {rejectedCount:rejected.size} : {}),
      ...(detailed ? {waitingAuthorization:expired?pending.size:0,oldestMinutes:Math.max(0,Math.floor((this.now()-oldest)/60000))} : {})};
  }

  statuses(urls) {
    const result = new Map();
    for (const item of this.records(new Set(urls.map(canonicalDocumentUrl)))) {
      const {url, feishu, status, version, generation, row} = item;
      const link = canonicalDocumentUrl(url);
      if (result.has(link) && (result.get(link).wechat !== 'none' || !row)) continue;
      const connected = this.canDeliver(generation);
      const paused = ['pending','retrying'].includes(status) && (!connected ? this.waitingFor(generation) : row?.paused==='reply' ? undefined : row?.paused);
      const notice = item.notice;
      result.set(link, { link, feishu, wechat:status, version, connected,
        ...(row ? {wechatDetail:{retryCount:row.attempt ?? 0,retryAt:row.retryAt,paused:paused || undefined}} : {}),
        ...(notice?.status === 'failed' || notice?.retryCount || (feishu === 'pending' && this.service.offline?.()) ? {feishuDetail:{
          paused:this.service.offline?.() && ['pending','failed'].includes(feishu) && (feishu === 'pending' || notice.retryAt) ? 'network' : notice.paused,
          code:notice.diagnostic?.code, reason:notice.error, retryCount:notice.retryCount,
          retryAt:notice.retryAt, review:notice.review,
        }} : {}),
        ...(status === 'failed' && needsReply(row) && (!this.binding.replyId || this.awaitingReply(generation)) ? {awaitingReply:true} : {}),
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
        this.service.store.telemetry?.retryStatus?.('wechat',key,task,{state:'success',attempts:row.attempt,manual:true,
          recoveryTrigger:'manual',queueMs:row.queuedAt!=null ? this.now()-row.queuedAt : undefined});
        return { ok:true };
      }
      if (action === 'resend' && await this.send(generation,event,title,item.url,guard,task,item,true)) return { ok:true };
    }
    throw new ServiceError(409,'推送状态或绑定已变化，请刷新后核对');
  }

  async recover(trigger='timer') {
    if (this.sendingGeneration || this.recovery || this.service.closed || this.service.offline?.()) return;
    const {replyId, generation:owner} = this.binding;
    if (!owner) return;
    if (this.awaitingReply(owner)) {
      if (this.blockedOwner!==owner) this.markReplyQueue(owner);
      this.blockedOwner=owner;
      return;
    }
    this.blockedOwner=undefined;
    if (!this.canDeliver(owner)) return;
    const fresh = replyId && (this.scannedOwner!==owner || this.scannedReply!==replyId);
    const changed = () => this.binding.generation!==owner || this.binding.replyId!==replyId;
    if (!fresh && !this.service.store.db.prepare("SELECT 1 FROM settings WHERE key GLOB 'wechat-attempt:*' AND (json_extract(body,'$.status')='pending' OR json_extract(body,'$.retryAt')<=?) LIMIT 1").get(this.now())) return;
    this.recovery = (async () => {
      let complete=true;
      // On a new reply give explicitly rejected reports the first chance. A newer
      // deferred report must not consume that opportunity. send() rechecks ownership,
      // version and document validity before each claim.
      const queue=fresh ? [] : this.records();
      if (fresh) {
        for (const item of this.records()) {
          if (item.generation===owner && item.row && (item.row.status==='pending' || item.row.status==='retrying' ||
            (item.row.status==='failed' && needsReply(item.row)))) queue.push(item);
        }
        queue.sort((a,b)=>Number(needsReply(b.row))-Number(needsReply(a.row)) ||
          (a.row.queuedAt ?? 0)-(b.row.queuedAt ?? 0));
      }
      for (const item of queue) {
        const {generation,event,title,url,guard,task,row} = item;
        if (this.service.closed || changed() || !this.canDeliver(owner)) return;
        if (!row || generation!==owner) continue;
        const waiting = needsReply(row) && ['failed','retrying'].includes(row.status);
        if (waiting) {
          if (!fresh) continue;
        } else if (row.status !== 'pending' && !(row.status === 'retrying' && row.retryAt <= this.now())) continue;
        const claimed=await this.send(generation,event,title,url,guard,task,item,waiting,trigger);
        if (waiting && !claimed) complete=false;
      }
      // An interrupted scan must be eligible again on reconnect, even if
      // the owner has not sent a second message.
      if (complete && !this.service.closed && !changed() && this.canDeliver(owner)) {
        this.scannedOwner=owner;
        this.scannedReply=replyId;
      }
    })();
    try { await this.recovery; } finally { this.recovery = undefined; }
    if (!this.service.closed && changed()) await this.recover(this.binding.generation===owner?'reply':'connected');
    else if (!this.service.closed && this.deferredGeneration===owner) {
      this.deferredGeneration=undefined;
      await this.recover('timer');
    }
  }
}
