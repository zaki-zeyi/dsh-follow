// Older receipts put names and free-form notes in the same array. Only exact
// selections identify a company. Never infer one from a short name or a note.
export function normalizeAnalysisGaps(report, companies = report.companies) {
  const selected = new Set(companies), names = new Set(), reasons = new Set();
  const values = value => Array.isArray(value) ? value : [value];
  const clean = value => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').trim() : '';
  function note(value) {
    const text = clean(value);
    if (text && reasons.size < 60) reasons.add(text.slice(0, 1800));
  }
  for (const value of [...values(report.insufficient), ...values(report.insufficientReasons)]) {
    const name = clean(value?.company ?? value);
    const reason = clean(value?.reason);
    if (selected.has(name)) names.add(name);
    if (reason) note(name ? name + '：' + reason : reason);
    else if (!selected.has(name)) note(name);
  }
  const result = { ...report, insufficient: [...names] };
  if (reasons.size) result.insufficientReasons = [...reasons];
  else delete result.insufficientReasons;
  return result;
}

// A receipt and its index can carry complementary fields for one publication.
export function withIndexGaps(report, other) {
  if (!other || report.url !== other.url || Date.parse(report.updatedAt) !== Date.parse(other.updatedAt)) return report;
  return normalizeAnalysisGaps({
    ...report,
    insufficient: [...(report.insufficient ?? []), ...(other.insufficient ?? [])],
    insufficientReasons: [...(report.insufficientReasons ?? []), ...(other.insufficientReasons ?? [])],
  });
}

export function analysisMarkdown(payload) {
  const { report, insufficient, insufficientReasons = [] } = payload;
  if (!insufficient.length && !insufficientReasons.length) return report;
  const lines = [];
  if (!report.includes('资料不足')) lines.push('## 资料不足');
  if (insufficient.length && (lines.length || !insufficient.every(name => report.includes(name))))
    lines.push('涉及公司：' + insufficient.join('、'));
  for (const reason of insufficientReasons) if (!report.includes(reason)) lines.push('- ' + reason);
  return lines.length ? report + '\n\n' + lines.join('\n') : report;
}

export const analysisGapPrompt = '没有缺口时两组数组都留空。有缺口时，将资料不足的公司放进 insufficient 数组，只填所选公司全名。将具体缺口逐条放进 insufficientReasons 字符串数组，写明涉及的公司或共同缺口。报告正文标注“资料不足”并说明原因，不推断或编造。';
