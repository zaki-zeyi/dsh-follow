import { deliverPrimary } from './feishu-delivery.mjs';
import { isNewReport } from './new-reports.mjs';
import { internalNotificationText } from './internal-materials.mjs';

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
    if (task.newReportUrls && ![task.publication?.url, task.publication?.minutesUrl].some(url => url && isNewReport(task, url))) return task;
    if (!task.internal || task.status !== 'ready' || task.publication.status !== 'published' || task.notification?.status === 'sent') return task;
    const links = [task.publication.url,task.publication.minutesUrl].filter(url=>url && isNewReport(task,url));
    return deliverPrimary(service,task,options,()=>internalNotificationText(task),links);
  }
  async close() {
    await Promise.allSettled(this.active.values());
  }
}
