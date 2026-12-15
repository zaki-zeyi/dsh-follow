import { topicMergeRules } from './library-merge-prompt.mjs';
import { prdLibraryMergeRules, prdReportRequirements } from './prd-prompt-blocks.mjs';
export function canRetryTopicDaily(report, date) {
  if (report.remoteOnly) return false;
  if (report.status === 'failed') return true;
  if (report.status !== 'interrupted' || report.scheduled?.kind !== 'topic' ||
      report.publication?.status === 'published') return false;
  const planned = Date.parse(report.scheduled.scheduledFor);
  const midnight = Date.parse(date + 'T00:00:00+08:00');
  return planned >= midnight && planned < midnight + 86400000;
}
export const TOPIC_FOLDER = '主题追踪';
export const LEGACY_TRACKING_FOLDER = '专题追踪';
export const LEGACY_TOPIC_FOLDER = '专题调研';
export const LEGACY_FLAT_TOPIC_FOLDER = '专题调研库';
export const NESTED_TOPIC_FOLDERS = [TOPIC_FOLDER, LEGACY_TRACKING_FOLDER, LEGACY_TOPIC_FOLDER];
export const legacyTotalTitle = (question, rootName = TOPIC_FOLDER) => question + (rootName === LEGACY_FLAT_TOPIC_FOLDER ? LEGACY_TOPIC_FOLDER : rootName) + '总报';
export const topicTotalTitle = question => question + '主题追踪初始总报';
const previousCitationRule = '每个信息条目附可点击的原始来源链接和信息日期。';
export const topicCitationRule = '每个信息条目附可点击的原始来源链接和信息日期，链接紧跟该条正文，放在同一段落或列表项内。';
export function topicPrompt(v) {
  return `帮我对【${v.question.trim() || '调研方向'}】在【${v.sources.join('、') || '数据源'}】进行调研，并满足【${v.requirements?.trim() || '无'}】，生成初始总报（每个信息条目带信息来源链接，链接紧随信息条目正文后）。并呈现本次更新摘要。
${prdReportRequirements}`;
}
export function topicDailyPrompt(v, range = '调研时间范围') {
  return `帮我在【${range}】对【${v.question.trim() || '调研方向'}】在【${v.sources.join('、') || '数据源'}】进行调研，并满足【${v.requirements?.trim() || '无'}】，生成调研报告（每个信息条目带信息来源链接，链接紧随信息条目正文后）。保存日报飞书文档到日报的【存储位置】。
${prdReportRequirements}`;
}
// Only replace wording from the former built-in template; keep custom research requirements.
export function normalizeTopicPrompt(prompt) {
  return prompt
    .replaceAll(previousCitationRule, topicCitationRule)
    .replaceAll('关键信息注明来源链接和日期，并呈现本次更新摘要。', topicCitationRule+'呈现本次更新摘要。')
    .replace(/报告(?:按照|按|明确包含)【调研(?:方向|问题)】【调研结论】【调研依据】(?:组织)?/g,'报告结构根据调研内容组织')
    .replaceAll('报告按问题、结论、依据组织','报告结构根据调研内容组织');
}
// Strip only previously shipped merge instructions from saved daily prompts.
export function independentDailyPrompt(prompt) {
  return normalizeTopicPrompt(prompt)
    .replace(/，?每日日报信息去重(?:增量保存|增量合并保存|合并保存)到【本(?:专题调研|专题追踪|主题追踪)】的总报。/g, text => text.startsWith('，') ? '。' : '')
    .replace('【合并规则】同【全量信息合并规则】。', '')
    .replace(prdLibraryMergeRules.trim(), '').replace(topicMergeRules.trim(), '')
    .replace(/\n{3,}/g, '\n\n').trim();
}
