import { englishRange } from './report-language.mjs';
import { deliverPrimary } from './feishu-delivery.mjs';
import { isNewReport } from './new-reports.mjs';
import { assertDocumentAvailable } from './document-deletion-state.mjs';
import { assertTopicAvailable } from './topics.mjs';

export const isStandaloneReport = task => !task.topicDigest && Boolean(task.analysis || (task.topic && !task.topic.window));
export const hasReportNotification = task => !task.topicDigest && Boolean(task.briefing || task.topic || task.analysis);

export function reportNotificationText(task) {
  if (task.reportLanguage === 'en') {
    const {publication, topic, briefing} = task;
    const name = topic ? (topic.window ? 'Daily topic report' : 'Initial topic report') + ' · ' + topic.question
      : task.analysis ? 'Competitor analysis' : briefing.kind === 'daily' ? 'Daily company report' : 'Weekly company report';
    return [name + (publication.noUpdates ? ' — No updates' : ' is ready'),
      englishRange((topic ?? briefing)?.window?.display), publication.url].filter(Boolean).join('\n');
  }
  if (isStandaloneReport(task)) {
    const name = task.analysis ? '友商分析' : `主题初始总报 · ${task.topic.question}`;
    return `${name}已完成\n${task.publication.url}`;
  }
  const b = task.briefing ?? { kind: 'daily', window: task.topic.window };
  const name = task.topic ? '专题日报 · ' + task.topic.question : b.kind === 'daily' ? '日报' : '周报';
  return task.publication.noUpdates ? `${task.topic ? name + '\n' : ''}本${b.kind === 'daily' ? '日' : '周'}无更新\n${b.window.display}${task.publication.url ? '\n'+task.publication.url : ''}`
    : `${name}已完成\n${b.window.display}\n${task.publication.url}`;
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
    return deliverPrimary(s,t,options,()=>reportNotificationText(t),[t.publication.url].filter(Boolean),standalone);
  }
  async close(){await Promise.allSettled(this.active.values());}
}
