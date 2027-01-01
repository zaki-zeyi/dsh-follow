import { folderMismatchMessage, hasMismatchedFolder, hasTimedOutDelivery } from './receipt-recovery.mjs';
import { reportDelays, waitReason } from './retry-policy.mjs';
import { modelPause, failedModelCategory } from './native-model-failure.mjs';
import { beijingDate, isDailyForDate } from './daily-date.mjs';
import { randomUUID } from 'node:crypto';
import { topicDailyDocumentKey, topicDocumentKey, assertTopicAvailable } from './topics.mjs';
import { assertDocumentAvailable } from './document-deletion-state.mjs';
import { documentAvailable, documentsFor } from './report-documents.mjs';
import { notificationContext } from './notification-context.mjs';

const inspectionInterval = 5 * 60_000;
const retryLimit = reportDelays.length;

// Missing slots belong to the schedulers. Recovery reuses the original task.
export function scheduledReport(task) {
  return Boolean(task.scheduled && task.nativeSession && task.cloudOnly && !task.topicDigest &&
    (task.topic?.window || task.briefing));
}

// Keep the original dailyRecovery field so upgrades retain the attempt count
// and notification idempotency key for reports already under inspection.
function needsWeChatAlert(t) {
  const recovery = t.dailyRecovery;
  return t.wechatGeneration && recovery?.attempts >= retryLimit &&
    (!recovery.wechat || recovery.wechat === 'retrying');
}

function failedReport(t) {
  return t.nativeSession && t.cloudOnly && t.status === 'failed' && !t.resumeReason && t.reportRetry?.state !== 'stopped' &&
    !t.queuedSave?.retryPaused && (!t.dailyRecovery?.notified || needsWeChatAlert(t)) && t.publication.status !== 'published' &&
    (t.queuedSave || (!t.publication.url && !t.previousDelivery && !t.analysisReport?.url));
}

function reportLabel(t) {
  if (t.topicDigest) return '日报汇总';
  if (t.briefing) return t.briefing.kind === 'weekly' ? '公司周报' : '公司日报';
  if (t.topic) return (t.topic.window ? '主题日报' : '主题追踪') + ' · ' + t.topic.question;
  if (t.analysis) return '友商分析 · ' + t.analysis.companies.join(' × ');
  if (t.industry) return '公司追踪 · ' + t.industry.companies.join('、');
  return t.internal ? '其他资料解析' : '调研报告';
}

function failureText(t) {
  const period = t.topic?.window?.display ?? t.briefing?.window?.display ?? t.topicDigest?.date;
  return reportLabel(t) + (period ? '（' + period + '）' : '') +
    '自动重试 3 次后仍未完成。请打开资讯追踪平台，查看失败原因并手动重试。';
}

function needsNotice(t) {
  return scheduledReport(t) && t.status === 'ready' && t.publication.status === 'published' &&
    t.notification?.status === 'failed' && t.notification.retryCount == null &&
    ['reauthorize_user', 'repair_bot'].includes(t.notification.diagnostic?.action);
}

export class ScheduledRecovery {
  constructor(service, now = Date.now) {
    this.service = service;
    this.now = now;
    this.pending = new Set();
    this.deadlines = new Map();
    this.published = new Set();
    this.nextInspection = now() + inspectionInterval;
  }
  // Persist the deadline in the same transaction as the failure. Never use
  // updatedAt for subsequent attempts: saving a notice must not reset the clock.
  prepare(t,error,interruption) {
    if (!t.nativeSession || !t.cloudOnly) return;
    const prior = t.reportRetry;
    if (t.status === 'ready' && t.publication?.status === 'published') {
      if (prior && prior.state !== 'recovered') t.reportRetry = {state:'recovered',attempts:this.attempts(t)};
      return;
    }
    if (t.status === 'interrupted' && !t.resumeReason) {
      if (prior?.state === 'running' && ['plugin_shutdown','restart_recovery'].includes(interruption) &&
          t.dailyRecovery?.attempts) t.dailyRecovery.attempts--;
      delete t.reportRetry;
      return;
    }
    // A mismatched receipt may refer to an existing document in a different
    // folder. Keep the original task for explicit correction, even after restart.
    if (t.status==='failed' && error?.diagnosticCause==='DIRECTORY_MISMATCH') {
      t.reportRetry={state:'stopped',attempts:this.attempts(t),reason:'directory_mismatch'};
      return;
    }
    if (!failedReport(t) && !t.resumeReason) {
      if (t.status === 'failed' && prior?.state === 'running') delete t.reportRetry;
      return;
    }
    if (prior && !['running','resuming'].includes(prior.state) && !error && !interruption) return;
    const restart = t.resumeReason === 'restart' || ['plugin_shutdown','restart_recovery'].includes(interruption);
    const wait = restart ? 'restart' : waitReason(error) ?? (this.service.offline?.() ? 'network' : t.resumeReason);
    // A retry interrupted before completion still has its full budget.
    if (wait && prior?.state === 'running' && t.dailyRecovery?.attempts) t.dailyRecovery.attempts--;
    const attempts = this.attempts(t);
    const meta=t.terminalId && this.service.store.terminal(t.terminalId);
    const pauseReason = modelPause(t,meta);
    const state = pauseReason || (attempts >= retryLimit ? 'exhausted' : wait ?? 'waiting');
    const now = this.now();
    const expiresAt = Date.parse(beijingDate(new Date(now))+'T00:00:00+08:00')+86_400_000;
    t.reportRetry = {state,attempts,
      ...(state==='waiting' && failedModelCategory(t,meta)==='RATE_LIMIT' ? {rateLimited:true} : {}),
      ...(wait && prior?.state === 'running' ? {resumeRetry:true} : {}),
      ...(t.briefing?.kind === 'weekly' && t.resumeReason ? {} : {expiresAt}),
      ...(state === 'waiting' ? {nextAt:now+reportDelays[attempts]} : {})};
  }
  track(t) {
    if (failedReport(t) || (scheduledReport(t) && t.resumeReason) || needsNotice(t)) this.pending.add(t.id);
    else { this.pending.delete(t.id); this.modelResumes.delete(t.id); }
    if (failedReport(t) && this.attempts(t) < retryLimit) {
      const attempts = this.attempts(t);
      const last = this.deadlines.get(t.id);
      // Pre-upgrade records may lack a deadline. Anchor them to the last
      // completed run, falling back to first observation for incomplete rows.
      const ended = Date.parse(t.runs?.at(-1)?.endedAt ?? t.updatedAt);
      const base = Number.isFinite(ended) ? Math.min(ended,this.now()) : this.now();
      const at = t.reportRetry?.attempts === attempts ? t.reportRetry.nextAt ?? 0
        : last?.attempts === attempts ? last.at : base + reportDelays[attempts];
      this.deadlines.set(t.id,{at,attempts});
    } else this.deadlines.delete(t.id);
    // Index only today's proven creations, never an old import, reused document
    // or ambiguous receipt. Rebuild the index during normal startup recovery.
    if (t.feishuRoot && t.feishuApp && t.status === 'ready' && t.publication?.status === 'published' && !t.topicDigest &&
        t.newReportUrls?.length && this.inRetryWindow(t)) this.published.add(t.id);
    else this.published.delete(t.id);
  }
  start() {
    this.timer = setInterval(() => void this.tick(), 60_000);
    this.timer.unref();
    void this.tick();
  }
  async close() {
    clearInterval(this.timer);
    await this.running;
  }
  tick() {
    if (this.service.closed) return;
    if (this.running) { this.again = true; return this.running; }
    this.running = this.run().catch(() => {
      this.service.store.runtimeLog('schedule.recovery.failed', {}, 'warn');
    }).finally(() => {
      this.running = undefined;
      if (this.again) { this.again = false; void this.tick(); }
    });
    return this.running;
  }
  inRetryWindow(t) {
    const today = beijingDate(new Date(this.now()));
    // Resuming an interrupted planned weekly run is separate from inspecting failures.
    if (t.briefing?.kind === 'weekly' && t.resumeReason && scheduledReport(t)) return true;
    if (t.topicDigest) return t.topicDigest.date === today;
    if (t.topic?.window || t.briefing?.kind === 'daily') return isDailyForDate(t, today);
    const time = Date.parse(t.scheduled?.scheduledFor ?? t.createdAt);
    return Number.isFinite(time) && beijingDate(new Date(time)) === today;
  }
  digestDay(t) {
    return this.service.topicDigest?.days(t.topicDigest.scope)?.[t.topicDigest.date];
  }
  attempts(t) {
    const previous = t.topicDigest ? this.digestDay(t)?.modelRetries : 0;
    return Math.max(t.dailyRecovery?.attempts ?? 0, previous ?? 0);
  }
  // Each explicit model switch can unlock only failures already present at
  // that moment. Keep the turn/run snapshot local and consume it before retry.
  modelResumes = new Map();
  modelChanged(onlyReason) {
    this.modelResumes.clear();
    for (const id of this.pending) {
      const t = this.service.store.get(id);
      if (!t || !failedReport(t) || !this.inRetryWindow(t) || this.attempts(t)>=retryLimit) continue;
      const meta = t.terminalId && this.service.store.terminal(t.terminalId);
      const reason = modelPause(t,meta);
      if (reason && (!onlyReason || reason===onlyReason) && t.reportRetry?.state===reason && this.matches(t,this.service.binding.applicationSnapshot(),{modelChange:true,snapshot:true}))
        this.modelResumes.set(id,{terminal:t.terminalId,turn:meta.turnSequence,run:t.runs.at(-1)?.id,reason,authConfirmed:onlyReason==='model_auth'});
    }
    if (this.modelResumes.size) return this.tick();
  }
  matches(t, app, {modelChange=false, snapshot=false}={}) {
    const s = this.service;
    if (!app || !t.feishuApp || s.closed || s.binding.completing || s.binding.configuring) return false;
    if (['mode','profile','appId','ownerOpenId'].some(k => t.feishuApp[k] !== app[k])) return false;
    const root = s.feishuSettings(app);
    if (t.feishuRoot?.folderToken !== root.folderToken ||
        (!root.folderToken && (t.feishuRoot?.folderUrl ?? t.feishuRoot?.rootName) !== (root.folderUrl ?? root.rootName))) return false;
    if (needsNotice(t)) return true;
    // Snapshot eligible failures at confirmation even when the first fresh
    // report is already running. Revalidate admission on dispatch and retry.
    if (!snapshot && !t.queuedSave && this.attempts(t) < retryLimit && s.researchWaiting?.()) return false;
    // Terminal history can be compacted while a persisted quota hold remains.
    if (!modelChange && !t.queuedSave && t.reportRetry?.state==='quota') return false;
    if (t.terminalId && modelPause(t,s.store.terminal(t.terminalId)) && !modelChange) return false;
    if (!this.inRetryWindow(t)) return false;
    if (s.gapChecks?.has(t.id) || s.active.has(t.id) || s.queue.some(j => j.id === t.id) || s.queuedSaves?.submissions?.has(t.id)) return false;
    if (t.topicDigest) {
      const day = this.digestDay(t);
      if (day?.taskId !== t.id || day.url || day.intent || day.creating || day.sent || day.retryRequested) return false;
    }
    if (failedReport(t)) {
      if (!modelChange && this.deadlines.get(t.id)?.at > this.now()) return false;
      const meta = t.terminalId && s.store.terminal(t.terminalId);
      if (modelChange && (!meta || meta.delivery || t.publication.status!=='pending' ||
          s.store.setting('save-stage:'+meta?.deliveryRequestId) || this.attempts(t)>=retryLimit)) return false;
      if (meta?.activity === 'working' || meta?.lastTurnReason === 'aborted') return false;
      // Never restart research while a submission, saved report or newer native turn exists.
      if (!t.queuedSave) {
        if (t.topic && s.store.setting(t.topic.window ? topicDailyDocumentKey(t) : topicDocumentKey(t))?.url) return false;
        if (meta?.delivery?.status === 'published' || meta?.delivery?.url) return false;
      }
      if (!scheduledReport(t)) return true;
    } else if (!scheduledReport(t) || !t.resumeReason || !['interrupted','failed'].includes(t.status) ||
        t.queuedSave || t.publication.status === 'published') return false;
    const plan = t.topic ? s.topicSchedules.get(t.topic.topicId) : s.briefingSchedules.get(t.briefing.kind);
    if (!plan?.enabled) return false;
    const activated = Date.parse(plan.activatedAt);
    return !plan.activatedAt || activated <= Date.parse(t.scheduled.scheduledFor) ||
      Boolean(t.topic && activated <= Date.parse(t.createdAt) && isDailyForDate(t,beijingDate(new Date(activated))));
  }
  async inspectDeliveries() {
    const s = this.service;
    for (const id of [...this.published]) {
      if (s.closed) return;
      try {
        const t = s.store.get(id);
        if (!t || !t.feishuApp || !t.feishuRoot || !t.newReportUrls?.length || !this.inRetryWindow(t)) {
          this.published.delete(id);
          continue;
        }
        s.assertStorageLocation(t);
        const docs = documentsFor(t).filter(d => documentAvailable(s,t,d.url));
        if (!docs.length) continue;
        // The two queues claim missing records synchronously before sending.
        // Existing failures, unknown outcomes and retries remain queue-owned.
        try {
          s.store.transaction(() => {
            const previous = t.notification;
            s.markReportNotificationPending(t,docs);
            if (!previous && t.notification) s.store.save(t);
          });
        } catch {
          s.store.runtimeLog('schedule.feishu.deferred',{taskId:id},'warn');
        }
        if (t.wechatGeneration) await s.wechatNotifications?.report(t,docs);
      } catch {
        s.store.runtimeLog('schedule.delivery.deferred',{taskId:id},'warn');
      }
    }
    try {
      if (!s.closed) await s.wechatNotifications?.inspectDigest?.(beijingDate(new Date(this.now())));
    } catch {
      s.store.runtimeLog('schedule.digest.deferred',{},'warn');
    }
  }
  async alertWeChat(t) {
    const s = this.service, binding = s.wechatBinding;
    if (!needsWeChatAlert(t) || !binding?.canSend(t.wechatGeneration)) return;
    s.assertStorageLocation(t);
    assertTopicAvailable(s,t.topic,t.feishuRoot,t.feishuApp);
    assertDocumentAvailable(s,t);
    const recovery = t.dailyRecovery;
    // WeChat has no idempotency key. A crash or timeout after claiming a
    // message must never produce a second alert on restart.
    recovery.wechat = 'unknown';
    s.save(t);
    let sent, failure;
    try { sent = await binding.send(t.wechatGeneration,failureText(t),error => { failure = error; }); }
    catch (error) { failure = error; }
    const latest = s.require(t.id);
    if (latest.dailyRecovery?.key !== recovery.key) return;
    const record = latest.dailyRecovery;
    if (sent) record.wechat = 'sent';
    else if (failure?.notConnected || failure?.expired) record.wechat = 'retrying';
    else if (failure?.rejected) {
      record.wechatAttempts = (record.wechatAttempts ?? 0) + 1;
      record.wechat = record.wechatAttempts <= retryLimit && !failure.expired ? 'retrying' : 'failed';
    }
    if (!sent) s.store.runtimeLog('schedule.wechat.failed',{taskId:t.id,status:record.wechat,
      errcode:failure?.errcode,ret:failure?.ret},'warn');
    s.save(latest);
  }
  async notifyExhausted(task) {
    const s = this.service;
    // Failure and success notifications must not share a deduplication key.
    const { recipient, application } = await notificationContext(s, {
      ...task, notificationRecipient:task.notificationRecipient ?? task.feishuApp.ownerOpenId,
    });
    const current = s.require(task.id);
    if (!this.matches(current, s.binding.applicationSnapshot()) || !failedReport(current) ||
        current.dailyRecovery?.key !== task.dailyRecovery.key) return;
    s.assertStorageLocation(current);
    assertTopicAvailable(s,current.topic,current.feishuRoot,current.feishuApp);
    assertDocumentAvailable(s,current);
    if (current.dailyRecovery.notified) return;
    const text = failureText(current);
    const response = await s.binding.json(['im','+messages-send','--as','bot','--user-id',recipient,
      '--text',text,'--idempotency-key',current.dailyRecovery.key],application);
    if (response.ok !== true) throw new Error('飞书尚未确认报告失败通知');
    const latest = s.require(task.id);
    if (latest.dailyRecovery?.key === current.dailyRecovery.key) {
      latest.dailyRecovery.notified = true;
      s.save(latest);
    }
  }
  pause(t,state) {
    if (!this.pending.has(t.id) || t.reportRetry?.state === state || this.attempts(t) >= retryLimit) return;
    if (!(failedReport(t) || t.resumeReason)) return;
    if (['quota','model_auth','model_missing'].includes(t.reportRetry?.state)) return;
    t.reportRetry = {...t.reportRetry,state,attempts:this.attempts(t),nextAt:this.deadlines.get(t.id)?.at || undefined};
    this.service.save(t);
    this.service.store.telemetry?.retryStatus?.('report',t.id,t,t.reportRetry);
  }
  holdUnverifiedDelivery(task) {
    if (!failedReport(task) || task.queuedSave || !task.terminalId) return false;
    const meta=this.service.store.terminal(task.terminalId);
    // Already queued by an older version. Inspect only the current task's
    // terminal inside the existing retry window.
    const mismatch=hasMismatchedFolder(task,meta);
    if (!mismatch && !hasTimedOutDelivery(task,meta)) return false;
    task.reportRetry={state:'stopped',attempts:this.attempts(task),reason:mismatch?'directory_mismatch':'delivery_unverified'};
    task.error=mismatch ? folderMismatchMessage : '交付超时后检测到本次报告回执，已停止自动重做。请在原会话核对飞书文档。';
    this.service.save(task);
    return true;
  }
  async run() {
    const s = this.service;
    if (s.closed || s.binding.completing || s.binding.configuring) return;
    const now = this.now(), inspect = now >= this.nextInspection;
    if (inspect) this.nextInspection += (1 + Math.floor((now - this.nextInspection) / inspectionInterval)) * inspectionInterval;
    const offline = s.offline?.();
    if (inspect && !offline) await this.inspectDeliveries();
    void s.feishuRecovery?.tick();
    let blocked;
    for (const id of [...this.pending]) {
      if (s.closed) return;
      try {
        const t = s.store.get(id);
        if (!t || (!needsNotice(t) && !this.inRetryWindow(t))) { this.pending.delete(id); this.modelResumes.delete(id); this.deadlines.delete(id); continue; }
        this.track(t);
        const resume = this.modelResumes.get(id);
        if (resume && (t.terminalId!==resume.terminal || t.runs.at(-1)?.id!==resume.run ||
            t.reportRetry?.state!==resume.reason || !failedReport(t))) { this.modelResumes.delete(id); continue; }
        if (!resume && this.deadlines.get(id)?.at > this.now()) continue;
        if (this.holdUnverifiedDelivery(t)) continue;
        if (offline) { this.pause(t,'network'); continue; }
        const app = s.binding.applicationSnapshot();
        if (!this.matches(t, app, {modelChange:Boolean(resume)})) continue;
        if (failedReport(t) && this.attempts(t) >= retryLimit) {
          if (!t.dailyRecovery?.key) {
            t.dailyRecovery = {...t.dailyRecovery, attempts:this.attempts(t), key:randomUUID()};
            s.save(t);
          }
          // A Feishu auth outage must not block the original WeChat binding.
          await this.alertWeChat(t);
          if (t.dailyRecovery.notified || s.closed) continue;
        }
        if (blocked) { this.pause(t,blocked); continue; }
        const identity = await s.binding.requireBound(app, { allowDeferred:false,background:true });
        const latest = s.require(id);
        const owner = latest.notificationRecipient ?? latest.feishuApp?.ownerOpenId;
        if (resume) {
          const meta=s.store.terminal(resume.terminal);
          if (this.modelResumes.get(id)!==resume || !failedReport(latest) || latest.runs.at(-1)?.id!==resume.run ||
              meta?.turnSequence!==resume.turn || modelPause(latest,meta)!==resume.reason ||
              latest.reportRetry?.state!==resume.reason) continue;
        }
        if (this.holdUnverifiedDelivery(latest)) continue;
        if (!this.matches(latest, s.binding.applicationSnapshot(), {modelChange:Boolean(resume)})) continue;
        if (!owner || identity.verifyDeferred || owner !== identity.openId || (app.appId && identity.appId !== app.appId)) {
          this.pause(latest,identity.verifyDeferred ? 'network' : 'authorization');
          continue;
        }
        s.assertStorageLocation(latest);
        if (resume) this.modelResumes.delete(id);
        if (needsNotice(latest)) await s.notifications.send(id);
        else if (failedReport(latest) || latest.reportRetry?.resumeRetry) {
          const attempts = this.attempts(latest);
          if (attempts >= retryLimit) await this.notifyExhausted(latest);
          else s.retry(id, 'research', { retrySource:resume?.authConfirmed?'auth_restore':undefined, dailyRecovery: {
            attempts: attempts + 1, ...(resume && { modelChanged:true }),
            key: latest.dailyRecovery?.key ?? randomUUID(),
          } });
        } else s.retry(id, 'research', {resume:true});
      } catch (error) {
        const reason = waitReason(error);
        if (reason) {
          blocked = reason;
          const latest = s.store.get(id);
          if (latest && !s.closed) this.pause(latest,reason);
          continue;
        }
        s.store.runtimeLog('schedule.recovery.deferred', { taskId:id, httpStatus:error.status }, 'warn');
      }
    }
    if (offline) return;
    if (!s.closed) await s.briefingSchedules.catchUpMissed();
    if (!s.closed) await s.topicDigest?.tick();
  }
}
