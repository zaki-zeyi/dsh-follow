import { libraryMergeRules } from './library-merge-prompt.mjs';
import { withReportFormat } from './report-format.mjs';
const labelFor = kind => kind === 'daily' ? '日报' : '周报';
export function reportWindow(kind, now = new Date(), days = kind === 'weekly' ? 7 : 1) {
  const date = new Date(now.getTime() + 8 * 3600000).toISOString().slice(0, 10);
  const end = new Date(date + 'T00:00:00+08:00');
  const start = new Date(end.getTime() - days * 86400000);
  const fmt = d => new Date(d.getTime() + 8 * 3600000).toISOString().slice(0,16).replace('T',' ');
  return { start: start.toISOString(), end: end.toISOString(), display: `${fmt(start)} 至 ${fmt(new Date(end - 60000))}（北京时间）` };
}
export function briefingPrompt(input, window) {
  return withReportFormat(`帮我统计【${window.display}】内，对【${input.companies.join('、')}】在【${input.sources.join('、')}】的【${input.dimensions.join('、')}】相关动态，并满足【${input.requirements || '无其他要求'}】，保存到飞书云盘【公司追踪 / ${labelFor(input.kind)}】（如有旧目录则沿用），同时按维度就地合并到【全量信息】对应公司文档，不新增“增量更新”章节。并呈现本次更新摘要。报告按公司组织，公司名称下按当前配置维度分条列出动态，每条附原始来源链接、披露日、事件发生日和入库日；未知日期标为待核对。按披露日统计，无更新的公司不列出，全部公司无更新时注明“本${input.kind === 'daily' ? '日' : '周'}无更新”。${libraryMergeRules}`);
}
