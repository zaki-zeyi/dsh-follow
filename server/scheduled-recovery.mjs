import { beijingDate, isDailyForDate } from './daily-date.mjs';
import { randomUUID } from 'node:crypto';
import { topicDailyDocumentKey, assertTopicAvailable } from './topics.mjs';
import { assertDocumentAvailable } from './document-deletion-state.mjs';
import { notificationContext } from './notification-context.mjs';

const inspectionInterval = 5 * 60_000;
const retryLimit = 3;

// Missing slots belong to the schedulers. Recovery reuses the original task.
export function scheduledReport(task) {
  return Boolean(task.scheduled && task.nativeSession && task.cloudOnly && !task.topicDigest &&
    (task.topic?.window || task.briefing));
}

function failedDaily(t) {
  return !t.queuedSave?.retryPaused && t.nativeSession && t.cloudOnly && !t.topicDigest && !t.resumeReason &&
    (t.topic?.window || t.briefing?.kind === 'daily') && t.status === 'failed' &&
    t.publication.status !== 'published' && !t.dailyRecovery?.notified &&
    (t.queuedSave || !t.publication.url);
}

function needsNotice(t) {
  return scheduledReport(t) && t.status === 'ready' && t.publication.status === 'published' &&
    t.notification?.status === 'failed' &&
    ['reauthorize_user', 'repair_bot'].includes(t.notification.diagnostic?.action);
}

export class ScheduledRecovery {
  constructor(service, now = Date.now) {
    this.service = service;
    this.now = now;
    this.pending = new Set();
    this.nextInspection = now() + inspectionInterval;
  }
  track(t) {
    if (failedDaily(t) || (scheduledReport(t) && t.resumeReason) || needsNotice(t)) this.pending.add(t.id);
    else this.pending.delete(t.id);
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
    return t.briefing?.kind === 'weekly' || isDailyForDate(t, beijingDate(new Date(this.now())));
  }
  matches(t, app, inspect) {
    const s = this.service;
    if (!app || !t.feishuApp || s.closed || s.binding.completing || s.binding.configuring) return false;
    if (['mode','profile','appId','ownerOpenId'].some(k => t.feishuApp[k] !== app[k])) return false;
    if (t.feishuRoot?.folderToken !== s.feishuSettings(app).folderToken) return false;
    if (needsNotice(t)) return true;
    if (!this.inRetryWindow(t)) return false;
    if (s.active.has(t.id) || s.queue.some(j => j.id === t.id) || s.queuedSaves?.submissions?.has(t.id)) return false;
    if (failedDaily(t)) {
      if (!inspect && !(t.dailyRecovery?.attempts >= retryLimit)) return false;
      // Never restart research while a submission, saved report or newer native turn exists.
      if (!t.queuedSave) {
        if (t.topic && s.store.setting(topicDailyDocumentKey(t))?.url) return false;
        const meta = t.terminalId && s.store.terminal(t.terminalId);
        if (meta?.activity === 'working' || meta?.delivery?.status === 'published') return false;
      }
      if (!t.scheduled) return true;
    } else if (!scheduledReport(t) || !t.resumeReason || !['interrupted','failed'].includes(t.status) ||
        t.queuedSave || t.publication.status === 'published') return false;
    const plan = t.topic ? s.topicSchedules.get(t.topic.topicId) : s.briefingSchedules.get(t.briefing.kind);
    return plan?.enabled && (!plan.activatedAt || Date.parse(plan.activatedAt) <= Date.parse(t.scheduled.scheduledFor));
  }
  async notifyExhausted(task) {
    const s = this.service;
    // Failure and success notifications must not share a deduplication key.
    const { recipient, application } = await notificationContext(s, {
      ...task, notificationRecipient:task.notificationRecipient ?? task.feishuApp.ownerOpenId,
    });
    const current = s.require(task.id);
    if (!this.matches(current, s.binding.applicationSnapshot(), true) || !failedDaily(current) ||
        current.dailyRecovery?.key !== task.dailyRecovery.key) return;
    s.assertStorageLocation(current);
    assertTopicAvailable(s,current.topic,current.feishuRoot,current.feishuApp);
    assertDocumentAvailable(s,current);
    const name = current.topic ? '主题日报 · ' + current.topic.question : '公司日报';
    const period = (current.topic ?? current.briefing).window.display;
    const text = name + '（' + period + '）自动重试 3 次后仍未完成。请打开资讯追踪平台，查看失败原因并手动重试。';
    const response = await s.binding.json(['im','+messages-send','--as','bot','--user-id',recipient,
      '--text',text,'--idempotency-key',current.dailyRecovery.key],application);
    if (response.ok !== true) throw new Error('飞书尚未确认日报失败通知');
    const latest = s.require(task.id);
    if (latest.dailyRecovery?.key === current.dailyRecovery.key) {
      latest.dailyRecovery.notified = true;
      s.save(latest);
    }
  }
  async run() {
    const s = this.service;
    if (s.closed || s.binding.completing || s.binding.configuring) return;
    const now = this.now(), inspect = now >= this.nextInspection;
    if (inspect) this.nextInspection += (1 + Math.floor((now - this.nextInspection) / inspectionInterval)) * inspectionInterval;
    for (const id of [...this.pending]) {
      if (s.closed) return;
      try {
        const t = s.store.get(id);
        if (!t || (!needsNotice(t) && !this.inRetryWindow(t))) { this.pending.delete(id); continue; }
        this.track(t);
        if (failedDaily(t) && !inspect && !(t.dailyRecovery?.attempts >= retryLimit)) continue;
        const app = s.binding.applicationSnapshot();
        if (!this.matches(t, app, inspect)) continue;
        const identity = await s.binding.requireBound(app, { allowDeferred:false,background:true });
        const latest = s.require(id);
        const owner = latest.notificationRecipient ?? latest.feishuApp?.ownerOpenId;
        if (!this.matches(latest, s.binding.applicationSnapshot(), inspect) || !owner || identity.verifyDeferred ||
            owner !== identity.openId || (app.appId && identity.appId !== app.appId)) continue;
        s.assertStorageLocation(latest);
        if (needsNotice(latest)) await s.notifications.send(id);
        else if (failedDaily(latest)) {
          const attempts = latest.dailyRecovery?.attempts ?? 0;
          if (attempts >= retryLimit) await this.notifyExhausted(latest);
          else s.retry(id, 'research', { dailyRecovery: {
            attempts: attempts + 1,
            key: latest.dailyRecovery?.key ?? randomUUID(),
          } });
        } else s.retry(id, 'research');
      } catch (error) {
        if (error.status === 428) break;
        s.store.runtimeLog('schedule.recovery.deferred', { taskId:id, httpStatus:error.status }, 'warn');
      }
    }
    if (!s.closed) await s.briefingSchedules.catchUpMissed();
    if (!s.closed) await s.topicDigest?.tick();
  }
}
