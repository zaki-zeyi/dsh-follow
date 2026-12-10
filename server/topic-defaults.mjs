import { withTopicMergeRules } from './library-merge-prompt.mjs';
import { prdLibraryMergeRules, prdReportRequirements } from './prd-prompt-blocks.mjs';
import { withReportFormat } from './report-format.mjs';
export const isFailedTopicDaily = report => report.status === 'failed' && !report.remoteOnly;
export const TOPIC_FOLDER = '专题追踪';
export const LEGACY_TOPIC_FOLDER = '专题调研';
export const LEGACY_FLAT_TOPIC_FOLDER = '专题调研库';
export const NESTED_TOPIC_FOLDERS = [TOPIC_FOLDER, LEGACY_TOPIC_FOLDER];
export const topicTotalTitle = (question, rootName = TOPIC_FOLDER) => question + (rootName === TOPIC_FOLDER ? '专题追踪总报' : '专题调研总报');
const previousCitationRule = '每个信息条目附可点击的原始来源链接和信息日期。';
export const topicCitationRule = '每个信息条目附可点击的原始来源链接和信息日期，链接紧跟该条正文，放在同一段落或列表项内。';
export function topicPrompt(v, rootName = TOPIC_FOLDER, replay = false, flat = rootName === LEGACY_FLAT_TOPIC_FOLDER) {
  if (rootName === TOPIC_FOLDER && !replay && !flat) {
    return `帮我对【${v.question.trim() || '调研方向'}】在【${v.sources.join('、') || '数据源'}】进行调研，并满足【${v.requirements?.trim() || '无'}】，生成调研报告（每个信息条目带信息来源链接，链接紧随信息条目正文后）。自动去重合并保存到飞书云盘【主题追踪】中的【特定调研专提】的【总报】。并呈现本次更新摘要。
${prdReportRequirements}`;
  }
  // Existing folders keep their verified path, including the legacy flat layout.
  const research = `帮我对【${v.question}】在【${v.sources.join('、')}】进行调研${v.requirements ? `，并满足【${v.requirements}】` : ''}，生成调研报告。${topicCitationRule}`;
  if (rootName === null) return withReportFormat(research + '自动去重合并保存到飞书云盘中该专题原有的位置，已有文档保留原标题和位置。呈现本次更新摘要。');
  const naming = replay ? '文档命名为' : '仅新建文档时命名为';
  return withReportFormat(research + `自动去重合并保存到飞书云盘【${rootName}】${flat ? '内的原有文档' : '对应专题的【总报】'}中，${naming}【${topicTotalTitle(v.question, rootName)}】。呈现本次更新摘要。`);
}
export function topicDailyPrompt(v,range='{{时间范围}}',rootName=TOPIC_FOLDER,flat=rootName===LEGACY_FLAT_TOPIC_FOLDER) {
  if (rootName === TOPIC_FOLDER && !flat) {
    return `帮我在【${range}】对【${v.question.trim() || '调研方向'}】在【${v.sources.join('、') || '数据源'}】进行调研，并满足【${v.requirements?.trim() || '无'}】，生成调研报告（每个信息条目带信息来源链接，链接紧随信息条目正文后）。保存日报飞书文档到日报的【存储位置】，每日日报信息去重增量合并保存到【本主题追踪】的总报。
${prdLibraryMergeRules}
${prdReportRequirements}`;
  }
  const research = `帮我在【${range}】内，对【${v.question}】在【${v.sources.join('、')}】进行调研，统计区间内的新披露${v.requirements ? `，并满足【${v.requirements}】` : ''}，生成专题日报。${topicCitationRule}`;
  if (flat && rootName) return withReportFormat(research + `去重更新飞书云盘【${rootName}】中的原有文档，保留原标题和位置。呈现本次更新摘要。`);
  if (rootName === null) return withReportFormat(withTopicTotalMerge(research + '保存到飞书云盘中该专题原有的位置，已有文档保留原标题和位置。呈现本次更新摘要。'));
  return withReportFormat(withTopicTotalMerge(research + `保存到飞书云盘【${rootName}】对应专题的【日报】目录，每期一份独立报告，不覆盖其他日期的日报。呈现本次更新摘要。`));
}
// Only replace wording from the former built-in template; keep custom research requirements.
export function normalizeTopicPrompt(prompt) {
  return prompt
    .replaceAll(previousCitationRule, topicCitationRule)
    .replaceAll('关键信息注明来源链接和日期，并呈现本次更新摘要。', topicCitationRule+'呈现本次更新摘要。')
    .replace(/报告(?:按照|按|明确包含)【调研(?:方向|问题)】【调研结论】【调研依据】(?:组织)?/g,'报告结构根据调研内容组织')
    .replaceAll('报告按问题、结论、依据组织','报告结构根据调研内容组织');
}
// Upgrade saved defaults and custom prompts without losing the user's research instructions.
export function withTopicTotalMerge(prompt) {
  const text=normalizeTopicPrompt(prompt).replaceAll('不覆盖总报或其他日期的日报','不覆盖其他日期的日报')
    .replace(/每日日报信息去重(?:增量保存|增量合并保存|合并保存)到【本专题调研】的总报。/g,'每日日报信息去重合并保存到【本专题追踪】的总报。');
  const requirement='每日日报信息去重合并保存到【本专题追踪】的总报。';
  return withTopicMergeRules(text.includes(requirement)?text:text+'\n'+requirement);
}
