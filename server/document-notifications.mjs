import { createHash } from 'node:crypto';
import { canonicalDocumentUrl } from './document-deletion-state.mjs';
import { documentsFor, documentAvailable } from './report-documents.mjs';
import { agentDeliverySchema } from './agent-delivery.mjs';
import { notificationContext } from './notification-context.mjs';
import { notificationFailure } from './notification-errors.mjs';
import { recordTrace } from './connection-trace.mjs';
import { ServiceError } from './service-error.mjs';

function keyFor(id,url) {
  const hash = createHash('sha256').update(JSON.stringify([id,canonicalDocumentUrl(url)])).digest('hex');
  return 'feishu-document:'+hash;
}

// One company batch may contain both new and updated files, and a single
// failed notification must not cause already delivered links to be sent again.
export class DocumentNotifications {
  constructor(service) { this.service = service; this.active = new Map(); }

  status(id,url) { return this.service.store.setting(keyFor(id,url))?.status ?? 'none'; }

  register(task) {
    for (const {url,separate} of documentsFor(task)) {
      if (separate && this.status(task.id,url)==='none')
        this.service.store.saveSetting(keyFor(task.id,url),{status:'pending'});
    }
  }

  async resume(task) {
    for (const {url,separate} of documentsFor(task)) {
      if (this.service.closed) return;
      if (separate && ['pending','sending'].includes(this.status(task.id,url)))
        await this.send(task.id,url).catch(() => {});
    }
  }

  send(id,url) {
    const key = keyFor(id,url);
    if (!this.active.has(key)) {
      const job = this.deliver(id,canonicalDocumentUrl(url),key).finally(()=>this.active.delete(key));
      this.active.set(key,job);
    }
    return this.active.get(key);
  }

  async deliver(id,link,key) {
    const s = this.service;
    const resolve = () => {
      const task = s.require(id);
      const doc = documentsFor(task).find(d=>d.separate && canonicalDocumentUrl(d.url)===link);
      if (s.closed || !doc || !agentDeliverySchema.safeParse({status:'published',url:link}).success ||
          !documentAvailable(s,task,link))
        throw new ServiceError(409,'报告或绑定已变化，请刷新后核对');
      return {task,doc};
    };
    const {task} = resolve();
    if (this.status(id,link)==='sent') return {ok:true};
    const hash = key.split(':')[1];
    const uuid = [hash.slice(0,8),hash.slice(8,12),'5'+hash.slice(13,16),'8'+hash.slice(17,20),hash.slice(20,32)].join('-');
    const attemptedAt = new Date().toISOString();
    s.store.saveSetting(key,{status:'sending',attemptedAt});
    try {
      const {recipient,application} = await notificationContext(s,task);
      const {doc} = resolve();
      const title = doc.title.replace(/[\s\p{Cc}\p{Cf}]+/gu,' ').trim().slice(0,300);
      const text = (task.industry ? '公司档案已收录 · ' : '') + title + '\n' + link;
      const result = await s.binding.json(['im','+messages-send','--as','bot','--user-id',recipient,
        '--text',text,'--idempotency-key',uuid],application);
      if (result.ok!==true) throw Object.assign(new Error('unconfirmed notification'),{stderr:JSON.stringify(result)});
      s.store.saveSetting(key,{status:'sent',sentAt:new Date().toISOString(),messageId:result.data?.message_id ?? result.message_id});
      recordTrace(s.store,'feishu.notification.sent',{taskId:id,appId:application.appId,phase:'bot_message',status:'completed'});
      return {ok:true};
    } catch (error) {
      const failure = notificationFailure(error);
      s.store.saveSetting(key,{status:'failed',attemptedAt,error:failure.message});
      recordTrace(s.store,'feishu.notification.failed',{taskId:id,code:failure.diagnostic.code??'UNKNOWN_ERROR',status:'failed'},'error');
      return {ok:false,error:failure.message};
    }
  }

  async close() { await Promise.allSettled(this.active.values()); }
}
