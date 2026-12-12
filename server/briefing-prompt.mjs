import { prdLibraryMergeRules, prdReportRequirements } from './prd-prompt-blocks.mjs';

export const labelFor = kind => kind === 'daily' ? '日报' : '周报';
export const briefingTitle = (kind, date = 'XXXX.XX.XX') => `公司追踪${labelFor(kind)}：${date}日`;
export function reportWindow(kind, now = new Date(), days = kind === 'weekly' ? 7 : 1) {
  const date = new Date(now.getTime() + 8 * 3600000).toISOString().slice(0, 10);
  const end = new Date(date + 'T00:00:00+08:00');
  const start = new Date(end.getTime() - days * 86400000);
  const fmt = d => new Date(d.getTime() + 8 * 3600000).toISOString().slice(0,16).replace('T',' ');
  return { start: start.toISOString(), end: end.toISOString(), display: `${fmt(start)} 至 ${fmt(new Date(end - 60000))}（北京时间）` };
}
export function briefingPrompt(input, window, title = briefingTitle(input.kind)) {
  const name = labelFor(input.kind), period = input.kind === 'daily' ? '日' : '周';
  return `帮我统计【${window.display}】内,【${input.companies.join('、') || '调研公司'}】在【${input.sources.join('、') || '数据源'}】的【${input.dimensions.join('、') || '调研维度'}】的相关动态，并满足【${input.requirements || '无其他要求'}】，保存到飞书云盘根目录的【公司追踪】的【${name}】目录中，名字为【${title}】。同时自动去重合并保存到飞书云盘根目录的【全量信息】的对应公司的资料中。并呈现本次更新摘要。
${prdReportRequirements}
${prdLibraryMergeRules}
【消息提醒】：所有追踪公司无更新时需由飞书机器人发送“本${period}无更新”的消息。否则向用户发送${name}飞书文档链接。每次完成报告后发送消息。`;
}
