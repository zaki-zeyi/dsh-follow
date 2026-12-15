// Recovery always reuses a stored task. Missing slots are owned by the two
// schedulers, which already persist their date-specific idempotency keys.
export function scheduledReport(task) {
  return Boolean(task.scheduled && task.nativeSession && task.cloudOnly && !task.topicDigest &&
    (task.topic?.window || task.briefing));
}

function needsNotice(t) {
  return t.status === 'ready' && t.publication.status === 'published' &&
    t.notification?.status === 'failed' &&
    ['reauthorize_user', 'repair_bot'].includes(t.notification.diagnostic?.action);
}

export class ScheduledRecovery {
  constructor(service) {
    this.service = service;
    this.pending = new Set();
  }
  track(t) {
    if (scheduledReport(t) && (t.resumeReason || needsNotice(t))) this.pending.add(t.id);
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
  matches(t, app) {
    const s = this.service;
    if (!app || !t.feishuApp || !scheduledReport(t) || s.closed || s.binding.completing || s.binding.configuring) return false;
    if (['mode','profile','appId','ownerOpenId'].some(k => t.feishuApp[k] !== app[k])) return false;
    if (t.feishuRoot?.folderToken !== s.feishuSettings(app).folderToken) return false;
    if (needsNotice(t)) return true;
    if (!t.resumeReason || !['interrupted','failed'].includes(t.status) || t.queuedSave ||
        t.publication.status === 'published' || s.active.has(t.id) || s.queue.some(j => j.id === t.id)) return false;
    const plan = t.topic ? s.topicSchedules.get(t.topic.topicId) : s.briefingSchedules.get(t.briefing.kind);
    return plan?.enabled && (!plan.activatedAt || Date.parse(plan.activatedAt) <= Date.parse(t.scheduled.scheduledFor));
  }
  async run() {
    const s = this.service;
    if (s.closed || s.binding.completing || s.binding.configuring) return;
    for (const id of [...this.pending]) {
      if (s.closed) return;
      try {
        const t = s.store.get(id);
        if (!t) { this.pending.delete(id); continue; }
        this.track(t);
        const app = s.binding.applicationSnapshot();
        if (!this.matches(t, app)) continue;
        const identity = await s.binding.requireBound(app, { allowDeferred:false });
        const latest = s.require(id);
        const owner = latest.notificationRecipient ?? latest.feishuApp?.ownerOpenId;
        if (!this.matches(latest, s.binding.applicationSnapshot()) || !owner || identity.verifyDeferred ||
            owner !== identity.openId || (app.appId && identity.appId !== app.appId)) continue;
        s.assertStorageLocation(latest);
        if (needsNotice(latest)) await s.notifications.send(id);
        else s.retry(id, 'research');
      } catch (error) {
        if (error.status === 428) break;
        s.store.runtimeLog('schedule.recovery.deferred', { taskId:id, httpStatus:error.status }, 'warn');
      }
    }
    if (!s.closed) await s.briefingSchedules.catchUpMissed();
    if (!s.closed) await s.topicDigest?.tick();
  }
}
