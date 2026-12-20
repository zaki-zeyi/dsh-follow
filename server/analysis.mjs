import { cardTask } from './native-progress.mjs';
import { larkExec as defaultExec, runLark } from './lark-cli.mjs';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { z } from 'zod';
import { normalizeAnalysisGaps, withIndexGaps } from './analysis-gaps.mjs';
import { analysisReportFields } from './agent-delivery.mjs';
import { ANALYSIS_FOLDER_NAME, analysisDefaultPrompt, cleanAnalysisTitle } from './analysis-defaults.mjs';
import { library, listDriveFolder } from './industry.mjs';
import { actualFolders, companyTrackingChildren } from './company-tracking-folders.mjs';
import { matchingFolders } from './folder-identity.mjs';
import { LibraryRefreshError, libraryReadError } from './library-errors.mjs';
import { documentRemoved, taskDocumentRemoved, assertDocumentAvailable, documentScope } from './document-deletion-state.mjs';


const label = z.string().trim().min(1).max(120).refine(v => !/[\x00-\x1f\x7f]/.test(v), '名称不能包含控制字符');
const uniqueChoices = z.array(label).max(60).transform(v => [...new Set(v)]).refine(v => v.length >= 1, '至少选择一项');

export const analysisInputSchema = z.object({
  companies: z.array(label).max(60).transform(v => [...new Set(v)]).refine(v => v.length >= 2, '至少选择两家公司'),
  dimensions: uniqueChoices,
  prompt: z.string().trim().min(10).max(14000).optional(),
  requirements: z.string().trim().max(2000).optional(),
}).strict();

export function analysisKey(root, app) {
  if (root.locations?.analysis) return 'industry-analysis-custom:' + JSON.stringify([app?.profile, app?.appId, app?.ownerOpenId, root.locations.analysis.token]);
  return 'industry-analysis:' + createHash('sha256').update(JSON.stringify([app?.profile ?? 'default', app?.appId ?? '', root.rootName ?? root.folderUrl ?? ''])).digest('hex');
}

export function analysisLibrary(store, root, app) {
  const cached = store.setting(analysisKey(root, app));
  const current = cached && !(cached.rootFolderToken && root.folderToken && cached.rootFolderToken !== root.folderToken)
    ? cached : { reports: [], folderToken: null, manifestUrl: null, syncedAt: null };
  return { ...current, reports: (current.reports ?? []).filter(report=>!documentRemoved(store,root,app,report.url)).map(report => ({ ...normalizeAnalysisGaps(report), title: cleanAnalysisTitle(report.title) })) };
}

const sameChoices = (left, right) => {
  const a = Array.isArray(left) ? left : [], b = Array.isArray(right) ? right : [];
  return a.length > 0 && a.length === b.length && new Set(a).size === a.length && a.every(name => b.includes(name));
};

// The 友商分析 page must show work that is still running and work that stopped,
// not only the reports already registered in the Feishu index. Reports keep the
// published shape; each one borrows the status of the task that produced it, and
// analysis tasks without a registered report are returned as cards of their own
// (`url` stays null until the report exists). Tasks are scoped to the same Feishu
// root/application namespace as the index, and nothing here is persisted, so the
// stored index keeps exactly what the Agent wrote.
export function analysisTaskCards(store, library, root, app) {
  const key = analysisKey(root ?? {}, app);
  const reports = (library.reports ?? []).filter(report=>!documentRemoved(store,root,app,report.url)).map(report => ({ ...report }));
  const newestFirst = (store.list?.() ?? [])
    .filter(task => task?.analysis && !taskDocumentRemoved(store,task) && Array.isArray(task.analysis.companies) && analysisKey(task.feishuRoot ?? {}, task.feishuApp) === key
      && !(root?.folderToken && task.feishuRoot?.folderToken && documentScope(task.feishuRoot, task.feishuApp) !== documentScope(root, app)))
    .map(task => cardTask(store, task))
    .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
  const claimed = new Set(), pending = [];
  for (const task of newestFirst) {
    const index = reports.findIndex((report, at) => !claimed.has(at) && (
      (report.taskId && report.taskId === task.id)
      || (task.analysisReport?.url && report.url === task.analysisReport.url)
      || sameChoices(report.companies, task.analysis.companies)
    ));
    if (index < 0) {
      // A retry of an already published comparison must not add a second card.
      if (!reports.some(report => sameChoices(report.companies, task.analysis.companies))) pending.push(task);
      continue;
    }
    claimed.add(index);
    const report = reports[index];
    report.taskId = task.status === 'ready' ? report.taskId ?? task.id : task.id;
    report.createdAt = task.createdAt;
    report.status = task.status;
    report.stage = task.stage;
    if (task.repairAction) report.repairAction = task.repairAction;
    if (task.reportRetry) report.reportRetry = task.reportRetry;
    if (task.status === 'ready' && task.publication?.url === report.url && task.publication.partial &&
        !report.insufficient?.length && !report.insufficientReasons?.length) {
      report.insufficientReasons = ['部分资料尚未核实，详见报告'];
    }
  }
  return {
    ...library,
    reports,
    tasks: pending.map(task => ({
      id: task.id,
      taskId: task.id,
      title: cleanAnalysisTitle(task.direction ?? `友商分析 · ${task.analysis.companies.join(' × ')}`),
      url: null,
      companies: task.analysis.companies,
      dimensions: task.analysis.dimensions ?? [],
      insufficient: [],
      status: task.status,
      stage: task.stage,
      repairAction:task.repairAction,
      reportRetry:task.reportRetry,
      error: task.error ?? null,
      createdAt: task.createdAt ?? null,
      updatedAt: task.updatedAt ?? task.createdAt ?? null,
    })),
  };
}

export function analysisTaskInput(input) {
  const { requirements, ...value } = analysisInputSchema.parse(input);
  const names = value.companies.length <= 3
    ? value.companies.join(' × ')
    : `${value.companies.slice(0, 2).join(' × ')} 等 ${value.companies.length} 家`;
  return {
    direction: `友商分析 · ${names}`.slice(0, 200),
    sources: '公司档案',
    prompt: value.prompt ?? analysisDefaultPrompt(value.companies, value.dimensions, requirements),
    analysis: requirements ? { ...value, requirements } : value,
  };
}

export function missingAnalysisSources(sourceLibrary, companies) {
  const available = new Set((sourceLibrary?.companies ?? []).filter(c => c.url).map(c => c.name));
  return companies.filter(name => !available.has(name));
}

export function mergeAnalysisDelivery(store, task, delivery, {delivered=false}={}) {
  if (!task.analysis) return null;
  assertDocumentAvailable({store},task);
  if(documentRemoved(store,task.feishuRoot,task.feishuApp,delivery.report?.url))throw new Error('该友商分析已删除，不能通过旧回执恢复');
  if (!delivery.analysisFolderToken) throw new Error('缺少友商分析目录 ID');
  if (!delivery.report) throw new Error('缺少友商分析报告链接');
  const report = normalizeAnalysisGaps(delivery.report);
  const expectedCompanies = new Set(task.analysis.companies);
  const expectedDimensions = new Set(task.analysis.dimensions);
  if ((!delivered && report.companies.length !== expectedCompanies.size) || report.companies.some(name => !expectedCompanies.has(name))) throw new Error('友商分析报告必须覆盖本次选择的全部公司');
  if (!delivered && (report.dimensions.length !== expectedDimensions.size || report.dimensions.some(name => !expectedDimensions.has(name)))) throw new Error('友商分析报告必须覆盖本次选择的全部对比维度');

  const key = analysisKey(task.feishuRoot, task.feishuApp);
  const current = analysisLibrary(store, task.feishuRoot, task.feishuApp);
  const manifestUrl = delivery.analysisManifestUrl ?? current.manifestUrl;
  if (!manifestUrl && !delivered) throw new Error('缺少友商分析报告索引链接');
  if (current.folderToken && current.folderToken !== delivery.analysisFolderToken) throw new Error('友商分析目录与已有目录不一致');
  if (current.manifestUrl && current.manifestUrl !== manifestUrl) throw new Error('必须复用已有友商分析报告索引');
  const previous = current.reports.find(item => item.taskId === task.id);
  if (previous && previous.url !== report.url) throw new Error('重试必须复用已有友商分析报告');
  // The remote index can arrive before the continuation receipt, without a local task ID.
  for (const item of current.reports) {
    if (item.url !== report.url || item.taskId === task.id) continue;
    if (item.taskId || !sameChoices(item.companies, report.companies) || !sameChoices(item.dimensions, report.dimensions))
      throw new Error('不同友商分析任务不能使用同一报告文档');
  }

  const entry = { ...report, taskId: task.id };
  const reports = [entry, ...current.reports.filter(item => item.taskId !== task.id && item.url !== report.url)];
  store.saveSetting(key, {
    rootFolderToken: task.feishuRoot.folderToken ?? current.rootFolderToken,
    folderToken: delivery.analysisFolderToken,
    manifestUrl,
    reports,
    syncedAt: current.syncedAt ?? null,
  });
  return entry;
}

const manifestReportSchema = analysisReportFields.extend({ taskId: z.string().uuid().optional() })
  .transform(report => normalizeAnalysisGaps(report));

export function parseAnalysisManifest(content) {
  let value;
  try {
    const text = String(content ?? '').trim();
    const start = text.indexOf('{'), end = text.lastIndexOf('}');
    if (start < 0 || end < start) throw new Error('missing JSON');
    value = JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new LibraryRefreshError('LIBRARY_INVALID_JSON', '友商分析报告索引不是有效 JSON，请在原会话修复索引；本地已同步记录保留');
  }
  const parsed = z.object({ reports: z.array(manifestReportSchema).max(1000) }).safeParse(value);
  if (!parsed.success) throw new LibraryRefreshError('LIBRARY_INVALID_SCHEMA', '友商分析报告索引字段格式不正确，请在原会话核对报告链接、公司、维度和日期；本地已同步记录保留');
  const reports = parsed.data.reports;
  if (new Set(reports.map(r => r.url)).size !== reports.length) throw new LibraryRefreshError('LIBRARY_DUPLICATES', '友商分析报告索引存在重复文档，请在原会话核对；本地已同步记录保留');
  return reports;
}

function analysisReadError(error) {
  if (error instanceof LibraryRefreshError) return error;
  const mapped = libraryReadError(error);
  mapped.message = mapped.message
    .replaceAll('公司索引', '友商分析报告索引')
    .replaceAll('读取飞书索引', '读取友商分析报告索引');
  return mapped;
}

async function discoverAnalysisIndex(root, app, run, command, knownToken) {
  if (!root.folderToken) return {};
  const list = async token => {
    const listing = await listDriveFolder(run, app, token, { command });
    if (listing.truncated) throw new LibraryRefreshError('LIBRARY_TOO_LARGE', '飞书目录未读取完整，友商分析本地记录保留');
    return listing.files;
  };
  const selected = root.locations?.analysis?.token;
  const { flat, nested } = selected ? { flat: [], nested: [] } : await companyTrackingChildren(list, root.folderToken);
  const folders = matchingFolders([...actualFolders(flat), ...nested], ANALYSIS_FOLDER_NAME);
  const matches = selected ? [{token:selected}] : knownToken ? folders.filter(file => file.token === knownToken) : folders;
  if (knownToken && !matches.length) throw new LibraryRefreshError('LIBRARY_CHANGED', '未找到已记录的友商分析目录；本地记录保留', 409);
  if (matches.length > 1) throw new LibraryRefreshError('FOLDER_AMBIGUOUS', '飞书存储位置存在多个友商分析目录；本地记录保留', 409);
  const folderToken = matches[0]?.token;
  if (!folderToken) return {};
  const indexes = (await list(folderToken)).filter(file => !file.shortcut_info && ['doc', 'docx', 'wiki'].includes(file.type) && String(file.name).replace(/\.(docx?|md)$/i, '') === '分析报告索引');
  if (indexes.length > 1) throw new LibraryRefreshError('FOLDER_INDEX_AMBIGUOUS', '友商分析目录存在多个报告索引；本地记录保留', 409);
  const manifestUrl = indexes[0]?.url;
  if (indexes.length && !/^https:\/\//.test(manifestUrl ?? '')) throw new LibraryRefreshError('FOLDER_INVALID_RESPONSE', '友商分析报告索引缺少链接；本地记录保留');
  return { folderToken, manifestUrl };
}

export async function refreshAnalysisLibrary(store, root, app, run = defaultExec, { command } = {}) {
  const key = analysisKey(root, app), current = analysisLibrary(store, root, app);
  const found = current.manifestUrl ? current : await discoverAnalysisIndex(root, app, run, command, current.rootFolderToken === root.folderToken ? current.folderToken : undefined);
  if (!found.manifestUrl) return current;
  const args = [...(app?.profile ? ['--profile', app.profile] : []), 'docs', '+fetch', '--doc', found.manifestUrl, '--doc-format', 'markdown', '--as', 'user'];
  const local = resolve(homedir(), '.local/bin/lark-cli');
  const executable = command ?? (existsSync(local) ? local : 'lark-cli');
  let stdout;
  try {
    ({ stdout } = await runLark(executable, args, { timeout: 20000, maxBuffer: 1024 * 1024, windowsHide: true, env: { ...process.env, LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' } }, run));
  } catch (error) {
    throw analysisReadError(error);
  }
  let response;
  try { response = JSON.parse(stdout); } catch { throw new LibraryRefreshError('LIBRARY_INVALID_RESPONSE', 'Lark CLI 返回格式异常，请检查 CLI 后重试；本地已同步记录保留'); }
  if (!response.ok) throw analysisReadError({ stdout });
  const remote = parseAnalysisManifest(response.data?.document?.content);
  const latest = analysisLibrary(store, root, app);
  if (latest.manifestUrl !== current.manifestUrl || latest.folderToken !== current.folderToken) throw new LibraryRefreshError('LIBRARY_CHANGED', '同步期间友商分析报告索引已改变，请刷新重试；本地记录保留', 409);

  const localByUrl = new Map(latest.reports.map(report => [report.url, report]));
  const tasks = store.list?.() ?? [];
  const reports = remote.filter(report=>!documentRemoved(store,root,app,report.url)).map(report => {
    const localReport = localByUrl.get(report.url);
    if (localReport && Date.parse(localReport.updatedAt) > Date.parse(report.updatedAt)) return localReport;
    const taskId = localReport?.taskId ?? tasks.find(task => task.analysis && documentScope(task.feishuRoot, task.feishuApp) === documentScope(root, app) && task.analysisReport?.url === report.url)?.id;
    return { ...withIndexGaps(report, localReport), ...(taskId ? { taskId } : {}) };
  });
  const remoteUrls = new Set(reports.map(report => report.url));
  for (const localReport of latest.reports) {
    if (!remoteUrls.has(localReport.url) && !current.reports.some(report => report.url === localReport.url && report.updatedAt === localReport.updatedAt)) reports.push(localReport);
  }
  return store.saveSetting(key, { ...latest, folderToken: found.folderToken, manifestUrl: found.manifestUrl,
    ...(found !== current ? { rootFolderToken: root.folderToken } : {}), reports, syncedAt: new Date().toISOString() });
}

export { ANALYSIS_FOLDER_NAME };
