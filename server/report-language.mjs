import { materialFolderName, DEFAULT_MATERIAL_DIRECTORY } from './material-directory-names.mjs';
// Display labels never replace the keys used by existing Feishu libraries.
const labels = new Map([
  ['全网', 'All websites'], ['其他资料', 'Other materials'],
  ['主营业务及产品', 'Business and products'], ['技术路线', 'Technology strategy'],
  ['产品规划及每代产品核心性能', 'Product roadmap and performance by generation'],
  ['团队背景及过往经历', 'Team and experience'], ['融资轮次及估值', 'Funding rounds and valuation'],
  ['企查查', 'Qichacha'], ['天眼查', 'Tianyancha'], ['36氪创投平台', '36Kr Venture Capital'],
  ['投中网', 'ChinaVenture'], ['艾瑞咨询', 'iResearch'], ['云岫资本公众号', 'Clouds Capital on WeChat'],
  ['IT桔子', 'ITjuzi'], ['芯东西', 'Chip Insights'], ['芯师爷', 'Xinshiye'], ['机器之心', 'Synced'],
  ['硬AI', 'Hard AI'], ['智东西', 'Zhidx'], ['半导体行业观察', 'Semiconductor Industry Insights'],
  ['甲子光年', 'Jazzyear'], ['铅笔道', 'PencilNews'],
]);
export const optionLabel = value => labels.get(value) ?? value;
export const englishRange = value => value?.replace(' 至 ', ' to ')
  .replace('（北京时间）', ' (Beijing time)').replace('（北京时间，结束时间不含）', ' (Beijing time, end excluded)');

const format = 'Group related findings under clear headings. Include a Summary section. Give results only. Link each claim to its source immediately after the claim, using the source name and date (YYYYMMDD).';
const merge = 'Merge verified facts into the relevant sections in place. Deduplicate, preserve earlier evidence and manual notes, and cite conflicting evidence. Do not append the whole report to a profile.';
const choices = (values, empty) => values?.map(optionLabel).join(', ') || empty;

// The read-only preview and submitted task use the same defaults. User prompts
// bypass this function. Company names, paths and research questions stay literal.
export function englishPrompt({topic, briefing, industry, analysis, internal, topicDigest}) {
  const input = topic ?? briefing ?? industry ?? analysis ?? internal ?? topicDigest;
  const requirements = input.requirements?.trim();
  const companies = input.companies?.join(', ') || '[companies]';
  const dimensions = choices(input.dimensions, '[research dimensions]');
  const sources = choices(input.sources, '[sources]');
  let instruction;
  if (topic) {
    const study = 'Research “' + (topic.question.trim() || '[topic]') + '” using ' + sources + '.';
    instruction = topic.window
      ? study + ' Cover ' + englishRange(topic.window.display) + '. Produce a standalone daily report for the configured Feishu destination. Leave the initial report unchanged.'
      : study + ' Prepare an initial overview for Feishu and summarize the main findings.';
  } else if (topicDigest) {
    instruction = 'Combine the daily topic reports into one Feishu digest. Summarize the overall findings in one or two sentences, then give one takeaway per topic in source order. The workbench will add each detailed summary and original report link.';
  } else if (internal) {
    instruction = 'Process ' + (internal.source || '[source]') + ' for the Feishu folder “' + materialFolderName(internal.directoryName ?? DEFAULT_MATERIAL_DIRECTORY, 'en') + '”. Extract the audio from video first. Preserve the original language in a verbatim transcript with speaker names, timestamps and a link to the original. Prepare English meeting notes with links to the transcript and original. Extract relevant company facts. ' + merge;
  } else if (analysis) {
    instruction = 'Compare ' + companies + ' across ' + dimensions + ' using only the existing Feishu company profiles. Cite the original profiles. Explain similarities and differences, highlight leading values in tables and use charts when helpful. Save the comparison in the configured competitor analysis folder.';
  } else {
    const study = 'Research ' + companies + ' across ' + dimensions + ' using ' + sources + '.';
    instruction = study + (briefing
      ? ' Cover ' + englishRange(briefing.window.display) + '. Prepare a ' + briefing.kind + ' company report for the configured Feishu folder. Distinguish verified periods with no updates from gaps in coverage. '
      : ' Summarize the changes. ') + 'Update the corresponding Feishu company profiles. ' + merge;
  }
  return ['Write in English.', instruction, !internal && !topicDigest && format,
    requirements && 'Additional requirements\n' + requirements].filter(Boolean).join('\n\n');
}

export function outputLanguage(task) {
  return task.reportLanguage === 'en'
    ? ['Use English for the report, findings and conversation unless the user explicitly requests another language. Keep verbatim transcripts in their original language. Preserve existing names, folder paths, configured dimension keys and all required protocol fields.']
    : [];
}

// English names for application-generated headings only. Cloud filenames
// double as stable lookup keys for history, so keep task.direction intact.
export function englishTitle(task) {
  const title = task.direction;
  if (!title) return title;
  if (task.industry) return title.replace(/^更新公司档案 · (\d+) 家公司$/, (_, count) =>
    'Update company profiles · ' + count + (count === '1' ? ' company' : ' companies'));
  if (task.analysis) return title.replace(/^友商分析 · /, 'Competitor analysis · ').replace(/ 等 (\d+) 家$/, ' and others ($1 total)');
  if (task.internal) return title.replace(/^其他资料解析 · /, 'Process materials · ');
  if (task.topicDigest) return title.replace(/^专题日报汇总 · /, 'Daily topic digest · ');
  if (task.topic) return title.replace(/^主题初始总报 · /, 'Initial topic report · ').replace(/^专题日报 · /, 'Daily topic report · ');
  if (task.briefing) return title.replace(/^公司追踪日报：([\d.]+)日$/, 'Daily company report · $1')
    .replace(/^公司追踪周报：([\d.]+)日$/, 'Weekly company report · $1');
  return title;
}
