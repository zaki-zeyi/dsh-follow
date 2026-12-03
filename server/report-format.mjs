export const REPORT_FORMAT = '【报告内容与出处】按逻辑分节并分条，突出结论，只写结果，不写思考过程。每条可核对事实正文后紧跟可点击的原始出处，链接文字用「来源名-YYYYMMDD」（例如「投中网-20250304」）。来源名优先用发布方名称，不知道时用来源域名；日期不明时写「日期待核对」，不得编造。';

export function withReportFormat(prompt) {
  const text = prompt ?? '';
  return text.includes(REPORT_FORMAT) ? text : `${text}\n\n${REPORT_FORMAT}`.trimStart();
}

export function reportCitationLabel(name, date) {
  return `${name}-${date ? date.replaceAll('-', '') : '日期待核对'}`;
}
