import { isNewReport } from './new-reports.mjs';
import { notificationApplicationMatches, notificationFailure } from './notification-errors.mjs';
import { notificationContext, notificationSent } from './notification-context.mjs';
import { recordTrace } from './connection-trace.mjs';
import { assertDocumentAvailable } from './document-deletion-state.mjs';
import { assertTopicAvailable } from './topics.mjs';

export const isStandaloneReport = task => !task.topicDigest && Boolean(task.analysis || (task.topic && !task.topic.window));
export const hasReportNotification = task => !task.topicDigest && Boolean(task.briefing || task.topic || task.analysis);

function reportNotificationText(task) {
  if (isStandaloneReport(task)) {
    const name = task.analysis ? '友商分析' : `主题初始总报 · ${task.topic.question}`;
    return `${name}已完成\n${task.publication.url}`;
  }
  const b = task.briefing ?? { kind: 'daily', window: task.topic.window };
  const name = task.topic ? '专题日报 · ' + task.topic.question : b.kind === 'daily' ? '日报' : '周报';
  return task.publication.noUpdates ? `${task.topic ? name + '\n' : ''}本${b.kind === 'daily' ? '日' : '周'}无更新\n${b.window.display}${task.publication.url ? '\n'+task.publication.url : ''}`
    : `${name}已完成${task.publication.partial ? '（部分资料缺失，详见报告）' : ''}\n${b.window.display}\n${task.publication.url}`;
}

export class BriefingNotifications {
  constructor(service) { this.service=service; this.active=new Map(); }
  send(id, options = {}) {
    if(this.active.has(id))return this.active.get(id);
    const job=this.deliver(id, options).finally(()=>this.active.delete(id));this.active.set(id,job);return job;
  }
  async deliver(id, options) {
    const s=this.service,t=s.require(id);
    if (!isNewReport(t, t.publication?.url) || !hasReportNotification(t) || t.status !== 'ready' || t.publication.status !== 'published' || t.notification?.status === 'sent') return t;
    const standalone = isStandaloneReport(t);
    if (standalone && !t.publication.url) return t;
    assertDocumentAvailable(s,t);
    if (standalone && t.topic) assertTopicAvailable(s,t.topic,t.feishuRoot,t.feishuApp);
    let attemptedAppId;
    try {
      const context=await notificationContext(s,t,options),{recipient,application,idempotencyKey}=context;
      attemptedAppId=application.appId;
      if (standalone) {
        // Authorization is asynchronous. Recheck the binding and deletion state before sending.
        const selected = s.binding.applicationSnapshot?.();
        if (!notificationApplicationMatches(application, selected) || application.profile !== selected?.profile
          || (t.notificationApp ?? t.feishuApp)?.profile !== selected?.profile
          || (selected?.ownerOpenId && selected.ownerOpenId !== recipient)) {
          throw Object.assign(new Error('current binding changed'), { code: 'BINDING_CHANGED' });
        }
        assertDocumentAvailable(s,t);
        if (t.topic) assertTopicAvailable(s,t.topic,t.feishuRoot,t.feishuApp);
      }
      t.notification={status:'sending',recipient,appId:application.appId,idempotencyKey,attemptedAt:new Date().toISOString()};s.save(t);
      const text=reportNotificationText(t);
      const response=await s.binding.json(['im','+messages-send','--as','bot','--user-id',recipient,'--text',text,'--idempotency-key',idempotencyKey],application);
      if(response.ok!==true)throw Object.assign(new Error('unconfirmed notification'), { stderr: JSON.stringify(response) });
      const messageId=response.data?.message_id??response.message_id;
      const notice=notificationSent(t,context);
      t.notification={...t.notification,status:'sent',sentAt:new Date().toISOString(),...(notice?{notice}:{}),...(messageId?{messageId:String(messageId)}:{})};s.save(t);
      if(context.changed)recordTrace(s.store,'feishu.notification.redirected',{taskId:t.id,previousAppId:context.previousAppId,appId:application.appId,status:'completed',phase:'bot_message'});
      recordTrace(s.store,'feishu.notification.sent',{taskId:t.id,appId:application.appId,phase:'bot_message',status:'completed'});
    } catch (error) {
      const failure = notificationFailure(error);
      recordTrace(s.store,'feishu.notification.failed',{taskId:t.id,appId:attemptedAppId,previousAppId:(t.notificationApp??t.feishuApp)?.appId,code:failure.diagnostic.code??'UNKNOWN_ERROR',phase:t.notification?.status==='sending'?'bot_message':'notification_preflight'},'error');
      t.notification={...t.notification,status:'failed',error:failure.message,diagnostic:failure.diagnostic};s.save(t);
    }
    return t;
  }
  async close(){await Promise.allSettled(this.active.values());}
}
