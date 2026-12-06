import { internalNotificationText } from './internal-materials.mjs';
import { notificationFailure } from './notification-errors.mjs';
import { notificationContext, notificationSent, sendBotNotification } from './notification-context.mjs';
import { recordTrace } from './connection-trace.mjs';

export class InternalMaterialNotifications {
  constructor(service) {
    this.service = service;
    this.active = new Map();
  }

  send(id, options = {}) {
    if (this.active.has(id)) return this.active.get(id);
    const job = this.deliver(id, options).finally(() => this.active.delete(id));
    this.active.set(id, job);
    return job;
  }

  async deliver(id, options) {
    const service = this.service;
    const task = service.require(id);
    if (!task.internal || task.status !== 'ready' || task.publication.status !== 'published' || task.notification?.status === 'sent') return task;
    let attemptedAppId;
    try {
      const context=await notificationContext(service,task,options),{recipient,application,idempotencyKey}=context;
      attemptedAppId=application.appId;
      task.notification = { status: 'sending', recipient, appId:application.appId, idempotencyKey, attemptedAt: new Date().toISOString() };
      service.save(task);
      const messageId = await sendBotNotification(service.binding, application, recipient, internalNotificationText(task), idempotencyKey);
      const notice=notificationSent(task,context);
      task.notification = { ...task.notification, status: 'sent', sentAt: new Date().toISOString(), ...(notice?{notice}:{}), ...(messageId ? { messageId: String(messageId) } : {}) };
      service.save(task);
      if(context.changed)recordTrace(service.store,'feishu.notification.redirected',{taskId:task.id,previousAppId:context.previousAppId,appId:application.appId,status:'completed',phase:'bot_message'});
      recordTrace(service.store,'feishu.notification.sent',{taskId:task.id,appId:application.appId,phase:'bot_message',status:'completed'});
    } catch (error) {
      const failure = notificationFailure(error);
      recordTrace(service.store,'feishu.notification.failed',{taskId:task.id,appId:attemptedAppId,previousAppId:(task.notificationApp??task.feishuApp)?.appId,code:failure.diagnostic.code??'UNKNOWN_ERROR',phase:task.notification?.status==='sending'?'bot_message':'notification_preflight'},'error');
      task.notification = {
        ...task.notification,
        status: 'failed',
        error: failure.message,
        diagnostic: failure.diagnostic,
      };
      service.save(task);
    }
    return task;
  }

  async close() {
    await Promise.allSettled(this.active.values());
  }
}
