import { deliverFeishu } from './feishu-delivery.mjs';
import { createHash } from 'node:crypto';
import { canonicalDocumentUrl } from './document-deletion-state.mjs';
import { documentsFor, documentAvailable } from './report-documents.mjs';
import { agentDeliverySchema } from './agent-delivery.mjs';
import { ServiceError } from './service-error.mjs';

function keyFor(id,url) {
  const hash = createHash('sha256').update(JSON.stringify([id,canonicalDocumentUrl(url)])).digest('hex');
  return 'feishu-document:'+hash;
}

// One company batch may contain both new and updated files, and a single
// failed notification must not cause already delivered links to be sent again.
export class DocumentNotifications {
  constructor(service) { this.service = service; this.active = new Map(); }

  save(id,url,row) { this.service.store.saveSetting(keyFor(id,url),row); }
  record(id,url) { return this.service.store.setting(keyFor(id,url)); }
  status(id,url) { return this.record(id,url)?.status ?? 'none'; }

  register(task, documents = documentsFor(task)) {
    for (const {url,separate} of documents) {
      if (separate && !this.record(task.id,url)) {
        this.save(task.id,url,{status:'pending'});
        this.service.feishuRecovery?.track(task.id,canonicalDocumentUrl(url),{status:'pending'});
      }
    }
  }

  async resume(task) {
    for (const {url,separate} of documentsFor(task)) {
      if (this.service.closed) return;
      if (separate && ['pending','sending'].includes(this.status(task.id,url)))
        await this.send(task.id,url).catch(() => {});
    }
  }

  send(id,url,options = {}) {
    const key = keyFor(id,url);
    if (!this.active.has(key)) {
      const job = this.deliver(id,canonicalDocumentUrl(url),key,options).finally(()=>this.active.delete(key));
      this.active.set(key,job);
    }
    return this.active.get(key);
  }

  async deliver(id,link,key,options) {
    const s = this.service;
    const resolve = () => {
      const task = s.require(id);
      const doc = documentsFor(task,s.missedCompanyLinks?.get(id)).find(d=>d.separate && canonicalDocumentUrl(d.url)===link);
      if (s.closed || !doc || !agentDeliverySchema.safeParse({status:'published',url:link}).success ||
          !documentAvailable(s,task,link))
        throw new ServiceError(409,'报告或绑定已变化，请刷新后核对');
      return {task,doc};
    };
    const {task} = resolve();
    if (this.status(id,link)==='sent') return {ok:true};
    const hash = key.split(':')[1];
    const uuid = [hash.slice(0,8),hash.slice(8,12),'5'+hash.slice(13,16),'8'+hash.slice(17,20),hash.slice(20,32)].join('-');
    const ok = await deliverFeishu(s,task,{
      ...options, previous:this.record(id,link),key:uuid,links:[link],validate:resolve,
      save(row) {
        s.store.saveSetting(key,row);
        s.feishuRecovery?.track(id,link,row);
      },
      text() {
        const {doc} = resolve();
        const title = doc.title.replace(/[\s\p{Cc}\p{Cf}]+/gu,' ').trim().slice(0,300);
        return (task.industry ? (task.reportLanguage === 'en' ? 'Company profile saved · ' : '公司档案已收录 · ') : '') + title + '\n' + link;
      },
    });
    return ok ? {ok} : {ok,error:this.record(id,link).error};
  }

  async close() { await Promise.allSettled(this.active.values()); }
}
