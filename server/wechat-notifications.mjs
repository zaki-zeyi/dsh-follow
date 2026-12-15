import { isNewReport } from './new-reports.mjs';
import { createHash } from 'node:crypto';
import { agentDeliverySchema } from './agent-delivery.mjs';
import { assertDocumentAvailable } from './document-deletion-state.mjs';
import { assertTopicAvailable } from './topics.mjs';
import { topicTotalTitle } from './topic-defaults.mjs';

function reportMessage(title, url) {
  if (typeof title !== 'string' || !agentDeliverySchema.safeParse({ status: 'published', url }).success) return;
  const { origin, pathname } = new URL(url);
  const link = origin + pathname.replace(/\/$/, '');
  const label = title.replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim();
  if (!label || link.length > 1400) return;
  return { link, text: `${label.slice(0, 300)}\n${link}` };
}

export class WeChatNotifications {
  constructor(service, binding) {
    this.service = service;
    this.binding = binding;
  }

  async report(task, documents) {
    const { publication } = task;
    if (!this.binding.canSend(task.wechatGeneration) || task.topicDigest || task.status !== 'ready' ||
        publication?.target !== 'feishu' || publication.status !== 'published') return;
    const total = task.topic?.workflowVersion === 468
      ? task.topicLibrary?.totalTitle ?? topicTotalTitle(task.topic.question) : undefined;
    const docs = documents ?? (task.industry ? (publication.companies ?? []).map(({ name, url }) => ({ title: name, url })) : [{
      title: task.analysisReport?.title ?? (!task.topic?.window ? total : undefined) ?? task.report?.title ?? task.direction,
      url: publication.url,
    },
    ...(task.internal && publication.minutesUrl ? [{ title: `会议纪要 · ${publication.sourceTitle || task.direction}`, url: publication.minutesUrl }] : [])]);
    const checkScope = () => {
      const activeApp = this.service.binding?.applicationSnapshot?.();
      if (task.feishuApp && ['mode', 'profile', 'appId', 'ownerOpenId'].some(field => task.feishuApp[field] !== activeApp?.[field])) return false;
      assertDocumentAvailable(this.service, task);
      if (task.topic) assertTopicAvailable(this.service, task.topic, task.feishuRoot, task.feishuApp);
      return true;
    };
    for (const { title, url } of docs) {
      if (isNewReport(task, url)) await this.send(task.wechatGeneration, 'report', title, url, checkScope, task);
    }
  }

  async send(generation, event, title, url, guard, task) {
    if (!this.binding.canSend(generation)) return;
    const message = reportMessage(title, url);
    if (!message) return;
    const { store } = this.service;
    const key = `wechat-attempt:${createHash('sha256').update(JSON.stringify([generation, event, message.link])).digest('hex')}`;
    try {
      if (guard?.() === false || store.setting(key)) return;
      // Record the attempt before any network call. An interrupted or uncertain
      // send is never repeated automatically (iLink does not deduplicate it).
      store.saveSetting(key, { attemptedAt: new Date().toISOString() });
      let sent=false;
      try { sent = await this.binding.send(generation, message.text); } catch { /* No confirmed send. */ }
      store.telemetry?.push?.('wechat',sent,key,task ?? (event.startsWith('digest:') ? {topicDigest:true} : undefined));
      store.runtimeLog(sent ? 'wechat.notification.sent' : 'wechat.notification.failed',
        { status: sent ? 'completed' : 'failed' }, sent ? 'info' : 'warn');
    } catch { /* A notification never invalidates a saved report. */ }
  }
}
