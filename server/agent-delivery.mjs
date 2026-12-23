import { normalizeAnalysisGaps } from './analysis-gaps.mjs';
import { gapReason } from './report-coverage.mjs';
import { z } from 'zod';
import { folderTokenSchema } from './feishu-folder.mjs';
import { cleanAnalysisTitle } from './analysis-defaults.mjs';

export const feishuUrl = (value, auth = false) => {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password && !u.port &&
      /(^|\.)(feishu\.cn|larksuite\.com)$/.test(u.hostname) &&
      (auth ? /^(accounts|open)\./.test(u.hostname) : /^\/(docx|docs|wiki)\/[A-Za-z0-9_-]+\/?$/.test(u.pathname));
  } catch { return false; }
};
export const companyReceiptSchema = z.object({ name: z.string().trim().min(1).max(120), url: z.string().max(2000).refine(v => feishuUrl(v), '必须是飞书文档链接'), updatedAt: z.string().datetime({ offset: true }).transform(v => new Date(v).toISOString()).optional(), dimensions: z.array(z.string().min(1).max(120)).max(60), conflicts: z.number().int().min(0).max(100000).default(0), added: z.number().int().min(0).max(100000).default(0) }).strict();
const reportLabel = z.string().trim().min(1).max(120).refine(v => !/[\x00-\x1f\x7f]/.test(v), '名称不能包含控制字符');
export const analysisReportFields = z.object({
  title: z.string().trim().min(1).max(200).transform(cleanAnalysisTitle),
  url: z.string().max(2000).refine(v => feishuUrl(v), '必须是飞书文档链接'),
  companies: z.array(reportLabel).min(2).max(60).transform(v => [...new Set(v)]),
  dimensions: z.array(reportLabel).min(1).max(60).transform(v => [...new Set(v)]),
  updatedAt: z.string().datetime({ offset: true }).transform(v => new Date(v).toISOString()),
  insufficient: z.unknown().optional(),
  insufficientReasons: z.unknown().optional(),
}).strict();
export const analysisReportSchema = analysisReportFields.transform(report => normalizeAnalysisGaps(report));
const industryReceipt = {
  topicRootFolderToken: folderTokenSchema.optional(),
  topicFolderToken: folderTokenSchema.optional(),
  topicDailyFolderToken: folderTokenSchema.optional(),
  topicTotalUrl: z.string().max(2000).refine(v => feishuUrl(v), '必须是飞书专题总报链接').optional(),
  materialFolderToken: folderTokenSchema.optional(),
  minutesFolderToken: folderTokenSchema.optional(),
  minutesUrl: z.string().max(2000).refine(v => feishuUrl(v), '必须是飞书会议纪要链接').optional(),
  reportFolderToken: folderTokenSchema.optional(),
  sourceFolderToken: folderTokenSchema.optional(),
  sourceMaterialUrl: z.string().max(4000).refine(v => {
    try {
      const url = new URL(v);
      return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
    } catch {
      return false;
    }
  }, '必须是 http 或 https 链接').optional(),
  sourceTitle: z.string().trim().min(1).max(240).optional(),
  noUpdates: z.boolean().optional(),
  gapReason: gapReason.optional().catch(undefined),
  partial: z.boolean().optional(),
  libraryFolderToken: folderTokenSchema.optional(),
  manifestUrl: z.string().max(2000).refine(v => feishuUrl(v)).optional(),
  companies: z.array(companyReceiptSchema).max(60).optional(),
  analysisFolderToken: folderTokenSchema.optional(),
  analysisManifestUrl: z.string().max(2000).refine(v => feishuUrl(v)).optional(),
  report: analysisReportSchema.optional(),
};
export const agentDeliverySchema = z.discriminatedUnion('status', [
  z.object({ folderToken: folderTokenSchema.optional(), requestId: z.string().uuid().optional(), status: z.literal('publishing'), url: z.string().max(2000).refine(v => feishuUrl(v)).optional() }),
  z.object({ folderToken: folderTokenSchema.optional(), requestId: z.string().uuid().optional(), status: z.literal('published'), url: z.string().max(2000).refine(v => feishuUrl(v), '必须是飞书文档链接') }),
  z.object({ folderToken: folderTokenSchema.optional(), requestId: z.string().uuid().optional(), status: z.literal('awaiting_authorization'), authorizationUrl: z.string().max(4000).refine(v => feishuUrl(v, true), '必须是飞书官方授权链接'), expiresAt: z.string().datetime({ offset: true }).optional() }),
  z.object({ folderToken: folderTokenSchema.optional(), requestId: z.string().uuid().optional(), status: z.literal('failed'), error: z.string().min(1).max(500), url: z.string().max(2000).refine(v => feishuUrl(v)).optional() }),
].map(schema => schema.extend(industryReceipt)));

export function agentPublication(delivery) {
  return { target: 'feishu', owner: 'agent', ...delivery, error: delivery.error ?? null };
}

// A local archive and a receipt reader only. All Feishu writes and authorization
// happen inside the user's interactive Agent, never in this publisher.
export class AgentPublisher {
  kind = 'agent';
  constructor(store, terminals) { this.store = store; this.terminals = terminals; }
  async publish(task, persist, signal) {
    signal.throwIfAborted();
    const id = `local-${task.id}-v${task.report.version}`;
    this.store.putDocument(id, task.report);
    task.localPublication = { target: 'local', status: 'published', documentId: id, url: `/api/local/documents/${id}` };
    const meta = task.terminalId ? this.terminals?.get(task.terminalId) : null;
    const p = agentPublication(meta?.workflow === 'manual-upload' || !meta ? { status: 'not_requested' } : meta?.delivery ?? { status: 'not_requested' });
    persist(p); return p;
  }
}

// Windows PowerShell can emit UTF-8 JSON with a BOM. Strip only that prefix;
// malformed JSON and invalid receipt fields still fail normal validation.
export function parseAgentDelivery(text, handoffTask) {
  const value = JSON.parse(text.replace(/^\uFEFF/, ''));
  // Some agents used the coverage flag as the status. Only a completed native
  // handoff can use this alias and it must still pass full document verification.
  if (handoffTask && value && !value.error) {
    const company = handoffTask.industry && Array.isArray(value.companies) && value.companies.some(c=>c.url===value.url) && value.libraryFolderToken;
    const analysis = handoffTask.analysis && value.url && value.analysisFolderToken;
    const report = value.url && ((handoffTask.briefing && value.reportFolderToken) ||
      (handoffTask.topic && value.topicFolderToken) || (handoffTask.topicDigest && value.folderToken));
    if (value.status === 'partial' && !value.noUpdates && value.partial !== false && (company || analysis || report)) {
      value.status = 'published';
      value.partial = true;
    }
    // A retry may report an unchanged document. Require the exact prior link,
    // then verify the report and index again before accepting it.
    if (value.status === 'noUpdates' && analysis && !value.partial && value.noUpdates !== false &&
        value.url && value.report?.url === value.url && handoffTask.previousDelivery?.待核对文档 === value.url) {
      value.status = 'published';
      value.noUpdates = true;
    }
  }
  if (handoffTask?.analysis && value?.status === 'published' && value.report && value.url && value.analysisFolderToken) {
    // Missing descriptive fields can be filled from the requested scope.
    const report = value.report;
    if (report.companies?.length === 1 && !handoffTask.analysis.companies.includes(report.companies[0]))
      throw new Error('友商分析公司与本次任务不一致');
    value.report = {
      ...report, url:report.url ?? value.url, title:report.title || handoffTask.direction || '友商分析',
      updatedAt:report.updatedAt ?? handoffTask.createdAt,
      companies:report.companies?.length >= 2 ? report.companies : handoffTask.analysis.companies,
      dimensions:report.dimensions?.length ? report.dimensions : handoffTask.analysis.dimensions,
    };
  }
  return agentDeliverySchema.parse(value);
}
