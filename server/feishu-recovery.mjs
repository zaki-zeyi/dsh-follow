import { FeishuReceipts } from './feishu-receipts.mjs';
import { documentAvailable, documentsFor } from './report-documents.mjs';
import { canonicalDocumentUrl } from './document-deletion-state.mjs';
import { isNewReport } from './new-reports.mjs';

// The durable queue is the original task/document notification. This index
// is rebuilt during normal startup recovery, not by scanning history on a timer.
export class FeishuRecovery {
  pending = new Map();
  receipts = new FeishuReceipts();
  constructor(service,now = Date.now) {
    this.service = service;
    this.now = now;
  }

  track(id,link,row) {
    this.receipts.remember(row);
    const key = JSON.stringify([id,link]);
    if (row?.status === 'pending' || (row?.status === 'failed' && Number.isFinite(row.retryAt))) {
      this.pending.set(key,{id,link,time:row.retryAt ?? 0});
    } else this.pending.delete(key);
  }

  restore(task) {
    const s = this.service;
    const restoreRow = (link,row,save) => {
      if (!row) return;
      if (row.status === 'sending' || (task.scheduled && row.status === 'failed' && row.retryCount == null &&
          row.attemptedAt && row.idempotencyKey && row.diagnostic?.action === 'retry')) {
        // An interrupted write (or an old generic timeout) has no receipt.
        // Never infer that a failed CLI process means Feishu did not send it.
        const canCheck = Boolean(Number.isFinite(Date.parse(row.attemptedAt)) && row.appId && row.recipient);
        row = {...row,status:'failed',retryCount:row.retryCount ?? 0,review:canCheck?'checking':'unknown',
          retryAt:canCheck ? Math.max(this.now(),Date.parse(row.attemptedAt)+30_000) : undefined,
          error:'上次飞书发送结果未确认，请核对机器人聊天记录。'};
        save(row);
      }
      this.track(task.id,link,row);
    };
    if (task.status !== 'ready' || task.publication?.status !== 'published' || task.topicDigest) return;
    restoreRow(undefined,task.notification,row=>{task.notification=row;s.store.save(task);});
    if (s.documentNotifications) for (const doc of documentsFor(task,s.missedCompanyLinks?.get(task.id))) {
      if (!doc.separate) continue;
      const link = canonicalDocumentUrl(doc.url);
      restoreRow(link,s.documentNotifications.record(task.id,link),row=>s.documentNotifications.save(task.id,link,row));
    }
  }

  start() {
    this.service.binding.onNotificationReady = () => {
      void this.tick(true);
      void this.service.scheduledRecovery?.tick();
      void this.service.topicDigest?.tick();
      this.service.queuedSaves?.wake?.();
      void this.service.wechatNotifications?.recover().catch(()=>{});
    };
    this.timer = setInterval(()=>{
      const offline = this.service.offline?.();
      if (this.wasOffline && !offline) this.service.binding.onNotificationReady?.();
      else void this.tick();
      this.wasOffline = offline;
    },15_000);
    this.timer.unref?.();
    void this.tick();
  }
  async close() {
    clearInterval(this.timer);
    this.service.binding.onNotificationReady = undefined;
    await this.running;
  }
  tick(reconnected = false) {
    if (this.service.closed) return;
    if (this.running) {
      if (reconnected) this.again = true;
      return this.running;
    }
    this.running = this.run(reconnected).finally(()=>{
      this.running = undefined;
      if (this.again) { this.again = false; void this.tick(true); }
    });
    return this.running;
  }
  async run(reconnected) {
    const s = this.service;
    if (s.offline?.()) return;
    for (const [key,item] of [...this.pending]) {
      if (s.closed || s.binding.completing || s.binding.configuring || s.binding.registration?.busy) return;
      if (item !== this.pending.get(key) || (!reconnected && item.time > this.now())) continue;
      const {id,link} = item;
      try {
        const t = s.store.get(id);
        const row = link ? s.documentNotifications.record(id,link) : t?.notification;
        if (!t || t.status !== 'ready' || t.publication.status !== 'published' ||
            !(row?.status === 'pending' || (row?.status === 'failed' && Number.isFinite(row.retryAt)))) {
          this.pending.delete(key);
          continue;
        }
        const auth = row.diagnostic?.action === 'reauthorize_user';
        if (item.time > this.now() && !((auth || row.paused) && reconnected)) continue;
        const urls = link ? [link] : [t.publication.url,t.publication.minutesUrl].filter(url=>url && isNewReport(t,url));
        if (!urls.length && !t.publication.noUpdates) { this.pending.delete(key); continue; }
        if (!(urls.length ? urls : [undefined]).every(url=>documentAvailable(s,t,url))) continue;
        if (auth && s.binding.requireBound) {
          const identity = await s.binding.requireBound(s.binding.applicationSnapshot(),{allowDeferred:false,background:true});
          if (identity.verifyDeferred || identity.openId !== (t.notificationRecipient ?? t.feishuApp?.ownerOpenId)) continue;
        }
        if (s.closed || item !== this.pending.get(key)) continue;
        const options = {automatic:true};
        if (link) await s.documentNotifications.send(id,link,options);
        else await (t.internal ? s.internalNotifications : s.notifications).send(id,options);
      } catch {
        s.store.runtimeLog('feishu.notification.deferred',{taskId:id,phase:'notification_preflight'},'warn');
      }
    }
  }
}
