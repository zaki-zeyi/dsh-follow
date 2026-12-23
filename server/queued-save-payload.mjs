import { normalizeAnalysisGaps } from './analysis-gaps.mjs';
import { gapReason } from './report-coverage.mjs';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ServiceError } from './service-error.mjs';

const label = z.string().trim().min(1).max(120).regex(/^[^\x00-\x1f\x7f]+$/);
const source = z.url({ protocol: /^https?$/ }).max(2000);
const fact = z.object({
  company: label.optional(),
  dimension: label,
  key: z.string().trim().min(1).max(240),
  date: z.iso.date(),
  text: z.string().trim().min(1).max(1800).transform(value => value.replace(/\s+/g, ' ')),
  sources: z.array(source).min(1).max(12).transform(urls => [...new Set(urls)]),
  sourceLabels: z.record(source, z.object({ name: label, date: z.iso.date().optional() }).strict()).optional(),
  conflict: z.boolean().default(false),
}).strict().refine(entry => !entry.sourceLabels || Object.keys(entry.sourceLabels).every(url => entry.sources.includes(url)), {
  path: ['sourceLabels'], message: '只能标注本条事实的来源链接',
});
export const savePayloadSchema = z.object({
  report: z.string().trim().min(1).max(250_000).optional(),
  facts: z.array(fact).max(500).default([]),
  minutes: z.object({ title: label, body: z.string().trim().min(1).max(250_000) }).strict().optional(),
  sourceTitle: label.optional(),
  insufficient: z.array(label).max(60).default([]),
  noUpdates: z.boolean().default(false),
  gapReason: gapReason.optional().catch(undefined),
  partial: z.boolean().default(false),
}).strict();

const analysisPayloadSchema = savePayloadSchema.extend({
  insufficientReasons: z.array(z.string().max(1800)).max(60).optional(),
});

export const saveDigest = value => createHash('sha256').update(value).digest('hex');
export const companyResearch = task => task.industry ?? task.briefing ?? task.internal?.research;
export const companyResource = (folder, name) => 'company:' + folder + ':' + name.normalize('NFKC');

export function validateSavePayload(task, input) {
  const payload = task.analysis && input && typeof input === 'object' && !Array.isArray(input)
    ? analysisPayloadSchema.parse(normalizeAnalysisGaps(input, task.analysis.companies))
    : savePayloadSchema.parse(input);
  const research = companyResearch(task);
  if (payload.noUpdates && (payload.partial || payload.facts.length || payload.insufficient.length || payload.insufficientReasons?.length)) throw new ServiceError(400, '有事实增量或资料缺口时不能标记为无更新');
  if (payload.noUpdates && (task.briefing || task.topic?.window) && !payload.report) {
    const weekly = task.briefing?.kind === 'weekly';
    payload.report = task.reportLanguage === 'en' ? (weekly ? 'No updates this week.' : 'No updates today.')
      : weekly ? '本周无更新' : '本日无更新';
  }
  if (!task.industry && (!task.topic || task.topic.window) && !payload.report) throw new ServiceError(400, '缺少报告正文');
  if (task.industry && !payload.facts.length && !payload.noUpdates && !payload.partial) throw new ServiceError(400, '请提交公司事实或明确报告资料状态');
  if (task.briefing && payload.report && !payload.facts.length && !payload.noUpdates) payload.partial = true;
  if (task.topic && !task.topic.window && !payload.facts.length && !payload.noUpdates && !payload.partial) throw new ServiceError(400, '请提交专题事实或明确报告资料状态');
  if (task.internal && !payload.minutes) throw new ServiceError(400, '缺少会议纪要');
  for (const entry of payload.facts) {
    if (task.topic) {
      if (entry.company) throw new ServiceError(400, '专题事实按专题提交，请省略 company');
    } else if (!research?.companies.includes(entry.company) || !research.dimensions.includes(entry.dimension)) {
      throw new ServiceError(400, '公司事实超出本次调研的公司或维度范围');
    }
  }
  return payload;
}

export const normalizedFact = value => value.normalize('NFKC').toLowerCase()
  .replace(/\p{White_Space}/gu, '').replace(/[。；;]+$/u, '');
