import { prdReportRequirements } from './prd-prompt-blocks.mjs';

export const DEFAULT_COMPANIES = '后摩智能、光羽芯辰、微纳核芯、原粒半导体、智辰半导体、九天睿芯、曦选创智、芯动力科技、元涌科技、算苗科技、登临科技、鲲云科技、铭芯启睿、亿铸科技、进迭时空、行云集成、九万里科技'.split('、');
export const DEFAULT_RESEARCH_SOURCE = '全网';
export const DEFAULT_DIMENSIONS = '主营业务及产品、技术路线、产品规划及每代产品核心性能、团队背景及过往经历、融资轮次及估值'.split('、');
export const DEFAULT_SOURCES = '企查查、天眼查、36氪创投平台、投中网、IT桔子、艾瑞咨询、云岫资本公众号、芯东西、芯师爷、机器之心、硬AI、智东西、半导体行业观察、甲子光年、铅笔道、其他资料'.split('、');

export function industryPrompt({ companies, sources, dimensions, requirements }) {
  return `帮我对【${companies.join('、') || '调研公司'}】在【${sources.join('、') || '数据源'}】进行【${dimensions.join('、') || '调研维度'}】的调研，并满足【${requirements || '无其他要求'}】，自动去重合并保存到飞书云盘【全量信息】中。并呈现本次更新摘要
${prdReportRequirements}`;
}
