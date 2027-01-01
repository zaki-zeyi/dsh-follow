import { documentToken } from './document-token.mjs';
import { canonicalDocumentUrl, documentRemoved, documentDeletionState } from './document-deletion-state.mjs';
import { larkExec as defaultExec, runLark } from './lark-cli.mjs';
import { companyReceiptSchema } from './agent-delivery.mjs';
import { z } from 'zod';
import { checkDriveAccess, LibraryRefreshError, libraryReadError } from './library-errors.mjs';
import { createHash } from 'node:crypto';
import { folderTokenFromUrl } from './feishu-folder.mjs';
import { DEFAULT_COMPANIES, DEFAULT_DIMENSIONS, DEFAULT_RESEARCH_SOURCE, DEFAULT_SOURCES, industryPrompt } from './industry-defaults.mjs';
import { materialSourceNames } from './material-directory-names.mjs';
import { LIBRARY_DIRECTORY, selectLibraryFolder } from './library-directory-names.mjs';
import { driveToken } from './folder-identity.mjs';
import { companyTrackingChildren } from './company-tracking-folders.mjs';
export { DEFAULT_COMPANIES, DEFAULT_DIMENSIONS, DEFAULT_SOURCES, industryPrompt };
const label = z.string().trim().min(1).max(120).refine(v => !/[\x00-\x1f\x7f]/.test(v), '名称不能包含控制字符');
const maxChoices = 60;
const choices = z.array(label).min(1).max(maxChoices).transform(v => [...new Set(v)]);
export const industryInputSchema = z.object({ companies: choices, dimensions: choices, sources: choices, requirements: z.string().trim().max(2000).default(''), prompt: z.string().trim().min(10).max(14000).optional() }).strict();
export const preferencesSchema = z.object({ dimensions: choices, sources: choices }).strict();
export function preferences(store) {
  const saved = store.setting('industry-preferences');
  return saved && Array.isArray(saved.sources) ? { ...saved, sources: materialSourceNames(saved.sources) }
    : saved ?? { dimensions: DEFAULT_DIMENSIONS, sources: DEFAULT_SOURCES };
}

const companyOptionsKey = 'industry-company-options';
const preferenceOptionsKey = 'industry-preference-options';
const optionNameSchema = z.object({ name: label }).strict();
const preferenceFieldSchema = z.enum(['dimensions', 'sources']);
const storedLabels = value => Array.isArray(value) ? value.flatMap(item => {
  const parsed = label.safeParse(item);
  return parsed.success ? [parsed.data] : [];
}) : [];
function optionChanges(saved) {
  // The old company setting was an array of custom additions only.
  return { added: storedLabels(Array.isArray(saved) ? saved : saved?.added), removed: storedLabels(saved?.removed) };
}
function optionValues(base, changes, extra = []) {
  const removed = new Set(changes.removed);
  return [...new Set([...base, ...changes.added, ...extra])].filter(name => !removed.has(name));
}
function updateOption(base, changes, name, { remove, extra, limitMessage, limitCode }) {
  const visible = optionValues(base, changes, extra);
  if (visible.includes(name) !== remove) return changes;
  if (remove) return { added: changes.added.filter(value => value !== name), removed: [...changes.removed, name] };
  if (visible.length >= maxChoices) throw Object.assign(new Error(limitMessage), { status: 400, code: limitCode });
  return {
    added: base.includes(name) ? changes.added : [...changes.added, name],
    removed: changes.removed.filter(value => value !== name),
  };
}
export function companyOptions(store, extra = []) {
  return { companies: optionValues(DEFAULT_COMPANIES, optionChanges(store.setting(companyOptionsKey)), extra) };
}
function changeCompanyOption(store, input, remove, extra = []) {
  const { name } = optionNameSchema.parse(input);
  return store.transaction(() => {
    const previous = optionChanges(store.setting(companyOptionsKey));
    const next = updateOption(DEFAULT_COMPANIES, previous, name, { remove, extra,
      limitMessage: `可选公司最多 ${maxChoices} 家`, limitCode: 'COMPANY_OPTIONS_LIMIT' });
    if (next !== previous) store.saveSetting(companyOptionsKey, next);
    return { companies: optionValues(DEFAULT_COMPANIES, next, extra) };
  });
}
export const addCompanyOption = (store, input) => changeCompanyOption(store, input, false);
export const removeCompanyOption = (store, input, extra) => changeCompanyOption(store, input, true, extra);

function preferenceBase(store) {
  const { dimensions, sources } = preferences(store);
  return { dimensions: storedLabels(dimensions), sources: [DEFAULT_RESEARCH_SOURCE, ...storedLabels(sources)] };
}
function visiblePreferences(base, changes) {
  return {
    dimensions: optionValues(base.dimensions, optionChanges(changes?.dimensions)),
    sources: optionValues(base.sources, optionChanges(changes?.sources)),
  };
}
// Keep the legacy preferences API (and saved task inputs) independent of
// chooser-only edits. Existing custom PUT values are part of the chooser base.
export const preferenceOptions = store => visiblePreferences(preferenceBase(store), store.setting(preferenceOptionsKey));
function changePreferenceOption(store, inputField, input, remove) {
  const field = preferenceFieldSchema.parse(inputField);
  const { name: rawName } = optionNameSchema.parse(input);
  const name = field === 'sources' ? materialSourceNames([rawName])[0] : rawName;
  return store.transaction(() => {
    const base = preferenceBase(store), changes = store.setting(preferenceOptionsKey);
    const previous = optionChanges(changes?.[field]);
    const next = updateOption(base[field], previous, name, { remove,
      limitMessage: `可选${field === 'dimensions' ? '维度' : '信源'}最多 ${maxChoices} 项`, limitCode: 'PREFERENCE_OPTIONS_LIMIT' });
    const updated = { ...changes, [field]: next };
    if (next !== previous) store.saveSetting(preferenceOptionsKey, updated);
    return visiblePreferences(base, updated);
  });
}
export const addPreferenceOption = (store, field, input) => changePreferenceOption(store, field, input, false);
export const removePreferenceOption = (store, field, input) => changePreferenceOption(store, field, input, true);

// Keep the logical namespace for existing scheduler/lock records. Company
// documents use the actual root token once known, independently of its label.
export function libraryNamespaceKey(root, app) { return 'industry-library:' + createHash('sha256').update(JSON.stringify([app?.profile ?? 'default', app?.appId ?? '', root.rootName ?? root.folderUrl ?? ''])).digest('hex'); }
const rootToken = root => root.folderToken ?? folderTokenFromUrl(root.folderUrl);
export function libraryKey(root, app) {
  if (root.locations?.library) return 'industry-library-custom:' + createHash('sha256')
    .update(JSON.stringify([app?.profile, app?.appId, app?.ownerOpenId, root.locations.library.token])).digest('hex');
  const token=rootToken(root);
  return token ? 'industry-library-root:' + createHash('sha256').update(JSON.stringify([app?.profile ?? 'default',app?.appId ?? '',token])).digest('hex') : libraryNamespaceKey(root,app);
}
// Direct-delivery installations must re-establish pre-upgrade associations
// from Drive once. A receipt's root stamp alone was never proof of ancestry.
const scopedLibraries = new WeakMap();
export function requireLibraryScope(store, directories, run) {
  scopedLibraries.set(store, {directories, run, pending:new Map()});
}
export async function ensureLibraryScope(store, root, app) {
  const scope = scopedLibraries.get(store);
  if (!scope || !rootToken(root)) return;
  const key = libraryKey(root,app);
  const cached = store.setting(key) ?? (!root.locations?.library && store.setting(libraryNamespaceKey(root,app)));
  if (!cached || cached.verifiedScope === key) return;
  if (!scope.pending.has(key)) {
    const {directories,run} = scope;
    const job = importLibrary(store,root,app,run ?? directories.run,{command:directories.command,rediscover:true})
      .finally(() => scope.pending.delete(key));
    scope.pending.set(key,job);
  }
  await scope.pending.get(key);
}
export function library(store, root, app) {
  const key=libraryKey(root,app), token=rootToken(root), exact=store.setting(key);
  if (scopedLibraries.has(store) && exact?.verifiedScope !== key)
    return {companies:[],folderToken:root.locations?.library?.token ?? null};
  if(exact)return {...exact,companies:exact.companies.filter(c=>!documentRemoved(store,root,app,c.url))};
  if (root.locations?.library) return { companies: [], folderToken: root.locations.library.token };
  const legacy=token && store.setting(libraryNamespaceKey(root,app));
  if(legacy){
    // Old releases did not always stamp the root. Recover only when task
    // receipts prove a unique root for the cached document; never guess by name.
    const roots=new Set((store.list?.()??[]).filter(t=>libraryNamespaceKey(t.feishuRoot??{},t.feishuApp)===libraryNamespaceKey(root,app)
      && t.feishuRoot?.folderToken && (legacy.manifestUrl && (t.industryLibrary?.manifestUrl===legacy.manifestUrl || t.analysisSources?.manifestUrl===legacy.manifestUrl)
        || legacy.companies?.some(c=>c.url===t.publication?.url))).map(t=>t.feishuRoot.folderToken));
    const provenRoot=legacy.rootFolderToken ?? (roots.size===1?[...roots][0]:null);
    if(provenRoot===token){store.saveSetting(key,{...legacy,rootFolderToken:token});return library(store,root,app);}
  }
  return {companies:[],folderToken:null};
}
// Decorate the private response only. Never put local session fields in the
// shared library or rely on the first page of task history for card ordering.
export function companyLibraryCards(store, root, app, index) {
  const cache = new Map(), key = libraryKey(root, app);
  const companies = index.companies.map(company => {
    if (!company.taskId || !store.get) return company;
    if (!cache.has(company.taskId)) cache.set(company.taskId, store.get(company.taskId));
    const task = cache.get(company.taskId);
    if (!task?.feishuRoot || task.feishuApp?.ownerOpenId !== app?.ownerOpenId ||
        libraryKey(task.feishuRoot, task.feishuApp) !== key) return company;
    const matches = c => c.name === company.name && canonicalDocumentUrl(c.url) === canonicalDocumentUrl(company.url);
    if (!task.publication?.companies?.some(matches) && !task.industryLibrary?.companies?.some(matches) &&
        !(task.industry?.companies?.includes(company.name) && task.publication?.url === company.url)) return company;
    return {...company, createdAt:task.createdAt};
  });
  return {...index,companies};
}

const sharedCompanyCard = z.object({ name: label, url: companyReceiptSchema.shape.url.transform(canonicalDocumentUrl) });
export function sharedCompanyCards(store, root, app) {
  const token = rootToken(root);
  // A display name alone cannot distinguish folders in the legacy namespace.
  if (!token) return { companies: [] };
  let cache = store.setting(libraryKey(root, app));
  if (!cache && !root.locations?.library) {
    // Unlike library(), a shared read must not consult private task receipts or
    // migrate settings. Only a stamped legacy cache proves which root owns it.
    const legacy = store.setting(libraryNamespaceKey(root, app));
    if (legacy?.rootFolderToken === token) cache = legacy;
  }
  if (scopedLibraries.has(store) && cache?.verifiedScope !== libraryKey(root,app)) return {companies:[]};
  const companies = [], names = new Set(), urls = new Set();
  if (cache?.manifestUrl) urls.add(canonicalDocumentUrl(cache.manifestUrl));
  for (const entry of Array.isArray(cache?.companies) ? cache.companies : []) {
    const card = sharedCompanyCard.safeParse(entry); // strip every field outside the allowlist
    if (!card.success) continue;
    const { name, url } = card.data;
    if (names.has(name) || urls.has(url) || documentRemoved(store, root, app, url)) continue;
    companies.push({ name, url });
    names.add(name); urls.add(url);
  }
  return { companies };
}
export function mergeCompanyDelivery(store, task, delivery, {preserveExisting=false}={}) {
  const research = task.industry ?? task.briefing ?? task.internal?.research;
  if (!research || !delivery.libraryFolderToken) return;
  const key = libraryKey(task.feishuRoot, task.feishuApp), current = library(store, task.feishuRoot, task.feishuApp);
  if (current.manifestUrl && delivery.manifestUrl && delivery.manifestUrl !== current.manifestUrl) throw new Error('必须复用已有公司索引文档');
  if (current.folderToken && delivery.libraryFolderToken !== current.folderToken) throw new Error(`${LIBRARY_DIRECTORY}目录与已有目录不一致`);
  if (!delivery.libraryFolderToken) throw new Error(`缺少${LIBRARY_DIRECTORY}目录 ID`);
  const names = new Set(); const urls = new Set();
  for (const c of delivery.companies ?? []) {
    if(documentDeletionState(store,task.feishuRoot,task.feishuApp,c.url))throw new Error('公司资料已删除或正在删除，旧回执不能恢复文档');
    if (!research.companies.includes(c.name) || names.has(c.name) || urls.has(c.url)) throw new Error('公司交付包含未请求公司或重复文档');
    const previous = current.companies.find(v => v.name === c.name);
    if (previous && previous.url !== c.url) throw new Error('已收录公司必须更新原文档，禁止重复创建');
    if (current.companies.some(v => v.name !== c.name && v.url === c.url)) throw new Error('不同公司不能使用同一文档');
    names.add(c.name); urls.add(c.url);
  }
  const byName = new Map(current.companies.map(c => [c.name, c]));
  for (const c of delivery.companies ?? []) {if(preserveExisting&&byName.has(c.name))continue;byName.set(c.name, { ...c, dimensions: [...new Set([...(byName.get(c.name)?.dimensions ?? []), ...c.dimensions])], updatedAt: c.updatedAt ?? new Date().toISOString(), taskId: task.id });}
  store.saveSetting(key, { ...(scopedLibraries.has(store) && {verifiedScope:key}), rootFolderToken:rootToken(task.feishuRoot), folderToken: delivery.libraryFolderToken, manifestUrl: delivery.manifestUrl ?? current.manifestUrl, companies: [...byName.values()] });
}
export function companyTaskInput(input) { const v = industryInputSchema.parse(input); return { direction: `更新${LIBRARY_DIRECTORY} · ${v.companies.length} 家公司`, sources: v.sources.join('、'), prompt: v.prompt ?? industryPrompt(v), industry: v }; }

// Read a known manifest document; never enumerate a user's Drive.
const timestamp = z.string().datetime({ offset: true });
const manifestCompanySchema = companyReceiptSchema.extend({ updatedAt: timestamp, taskId: z.string().uuid().optional() });
export function parseLibraryManifest(content, {folderDocumentIds} = {}) {
  let value;
  try {
    const text = String(content ?? '').trim();
    const start = text.indexOf('{'), end = text.lastIndexOf('}');
    if (start < 0 || end < start) throw new Error('missing JSON');
    value = JSON.parse(text.slice(start, end + 1));
  } catch { throw new LibraryRefreshError('LIBRARY_INVALID_JSON', '公司索引不是有效 JSON，请在原会话修复索引；本地已同步记录保留'); }
  const parsed = z.object({ companies: z.array(manifestCompanySchema).max(1000) }).safeParse(value);
  if (!parsed.success) throw new LibraryRefreshError('LIBRARY_INVALID_SCHEMA', '公司索引字段格式不正确，请在原会话核对公司链接、维度和日期；本地已同步记录保留');
  let companies = parsed.data.companies;
  if (folderDocumentIds) {
    // Imported indexes may contain duplicate rows or links copied from a
    // previous location. Only merge rows proven to describe the same file.
    const entries = new Map();
    for (const company of companies) {
      const id = documentToken(company.url);
      if (!folderDocumentIds.has(id)) continue;
      const previous = entries.get(id);
      if (previous && previous.name !== company.name)
        throw new LibraryRefreshError('LIBRARY_DUPLICATES', '同一档案对应多个公司名称，请先核对公司索引');
      const latest = previous && Date.parse(previous.updatedAt) > Date.parse(company.updatedAt) ? previous : company;
      entries.set(id, {...latest,dimensions:[...new Set([...(previous?.dimensions ?? []),...company.dimensions])]});
    }
    companies = [...entries.values()];
  }
  if (new Set(companies.map(c => c.name)).size !== companies.length || new Set(companies.map(c => c.url)).size !== companies.length) throw new LibraryRefreshError('LIBRARY_DUPLICATES', '公司索引存在重复公司或文档，请在原会话核对；本地已同步记录保留');
  return companies.map(c => ({ ...c, updatedAt: new Date(c.updatedAt).toISOString() }));
}
const importPageSize = 200, importLimit = 1000;
const importExcludedNames = new Set(['公司索引', '分析报告索引', '友商分析', '日报', '周报', '内部资料']);
function cliArgs(app, args) { return [...(app?.profile ? ['--profile', app.profile] : []), ...args]; }
async function runLarkCli(run, app, args, { command, timeout = 20000, listing = false } = {}) {
  try {
    const result = await runLark(command, args, { timeout, maxBuffer: 1024 * 1024, windowsHide: true, env: { ...process.env, LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' } }, run);
    return typeof result === 'string' ? result : result?.stdout ?? '';
  } catch (error) { throw libraryReadError(error,{listing}); }
}
function parseLarkJson(stdout) {
  try { return JSON.parse(stdout); }
  catch { throw new LibraryRefreshError('LIBRARY_INVALID_RESPONSE', 'Lark CLI 返回格式异常，请检查 CLI 后重试；本地已同步记录保留'); }
}
function larkData(response) { return response?.data ?? response ?? {}; }
function throwLarkFailure(response, stdout, listing=false) { if (response?.ok === false) throw libraryReadError({ stdout },{listing}); }
function cleanFileName(value) { return String(value ?? '').trim().replace(/\.(docx?|md)$/i, '').trim(); }
function fileType(file) { return String(file?.shortcut_info?.target_type ?? file?.type ?? '').toLowerCase(); }
function isCompanyDocument(file) { return ['docx', 'doc', 'wiki'].includes(fileType(file)) && /^https:\/\//.test(String(file?.url ?? '')); }
function fileUpdatedAt(file) {
  const value = Number(file?.modified_time);
  if (!Number.isFinite(value) || value <= 0) return new Date().toISOString();
  return new Date(value > 1e12 ? value : value * 1000).toISOString();
}
export async function listDriveFolder(run = defaultExec, app, token, options = {}) {
  const files = []; let pageToken; let pages = 0;
  do {
    const args = cliArgs(app, ['drive', 'files', 'list', '--folder-token', token, '--as', 'user', '--json', '--page-size', String(importPageSize), ...(pageToken ? ['--page-token', pageToken] : [])]);
    const stdout = await runLarkCli(run, app, args, {...options,listing:true});
    const response = parseLarkJson(stdout); throwLarkFailure(response, stdout, true);
    const data = larkData(response);
    if(!Array.isArray(data.files))throw new LibraryRefreshError('LIBRARY_INVALID_RESPONSE','飞书目录响应缺少文件列表，当前目录缓存已保留，请重试');
    files.push(...data.files);
    pageToken = data.has_more === false ? null : (data.next_page_token ?? data.page_token ?? null);
    if(data.has_more === true && !pageToken)throw new LibraryRefreshError('LIBRARY_INVALID_RESPONSE','飞书目录分页响应不完整，无法确认目录是否存在；未创建文件夹');
    pages++;
  } while (pageToken && pages < Math.ceil(importLimit / importPageSize));
  return { files: files.slice(0, importLimit), truncated: Boolean(pageToken) || files.length > importLimit };
}
async function fetchDocumentContent(run, app, docUrl, options = {}) {
  const stdout = await runLarkCli(run, app, cliArgs(app, ['docs', '+fetch', '--doc', docUrl, '--doc-format', 'markdown', '--as', 'user']), options);
  const response = parseLarkJson(stdout); throwLarkFailure(response, stdout);
  const content = larkData(response).document?.content;
  if (typeof content !== 'string') throw new LibraryRefreshError('LIBRARY_INVALID_RESPONSE', '公司索引内容为空或格式异常，请在原会话检查后重试；本地已同步记录保留');
  return content;
}
function companiesFromFiles(files) {
  const names = new Set(), urls = new Set(), companies = [];
  for (const file of files) {
    const name = cleanFileName(file?.name), url = String(file?.url ?? '');
    if (!name || importExcludedNames.has(name) || names.has(name) || urls.has(url) || !isCompanyDocument(file)) continue;
    names.add(name); urls.add(url);
    companies.push({ name, url, dimensions: [], added: 0, conflicts: 0, updatedAt: fileUpdatedAt(file) });
  }
  return companies;
}
function relatedTaskId(store, root, app, name, url, tasks = store.list?.()) {
  const key = libraryKey(root, app);
  return tasks?.find(task => task.industry?.companies?.includes(name) && libraryKey(task.feishuRoot, task.feishuApp) === key
    && (task.publication?.url===url || task.industryLibrary?.companies?.some(c=>c.name===name&&c.url===url)))?.id;
}
function mergeImportedCompanies(store, root, app, before, latest, imported) {
  let tasks;
  const related = company => relatedTaskId(store,root,app,company.name,company.url,tasks ??= store.list?.() ?? []);
  const companies=imported.map(company=>{
    const previous=latest.find(c=>c.name===company.name && c.url===company.url);
    if(!previous)return {...company,taskId:related(company)};
    return {...previous,...company,taskId:previous.taskId??related(company),
      dimensions:[...new Set([...(previous.dimensions??[]),...(company.dimensions??[])])]};
  });
  // Preserve only deliveries made while this read was in flight. Pre-existing
  // entries absent from the complete remote snapshot are no longer displayed.
  const names=new Set(companies.map(c=>c.name));
  for(const c of latest)if(!names.has(c.name)&&!before.some(old=>JSON.stringify(old)===JSON.stringify(c)))companies.push(c);
  return companies;
}
async function discoverLibrary(run, app, root, { command, libraryFolderToken: selectedToken, knownToken, directories } = {}) {
  const list = async token => {
    const listing = directories ? {files:await directories.list(app,token), truncated:false} :
      await listDriveFolder(run, app, token, { command });
    if (listing.truncated) throw new LibraryRefreshError('LIBRARY_TOO_LARGE', '目录读取未完成，已保留当前目录缓存，请缩小目录后重试');
    listing.files = listing.files.filter(file => !file.shortcut_info && (!file.parent_token || file.parent_token === token));
    return listing;
  };
  let libraryFolderToken = selectedToken ?? null;
  if (!libraryFolderToken) {
    const { flat, nested } = await companyTrackingChildren(async token => (await list(token)).files, root.folderToken);
    const selected = selectLibraryFolder([...flat, ...nested], knownToken);
    if (selected) libraryFolderToken = driveToken(selected);
  }
  const listing = libraryFolderToken ? await list(libraryFolderToken) : { files: [], truncated: false };
  const indexes = listing.files.filter(file => isCompanyDocument(file) && cleanFileName(file.name) === '公司索引');
  if(indexes.length > 1)throw new LibraryRefreshError('LIBRARY_INDEX_AMBIGUOUS','信息库存在多个【公司索引】，请先核对；本地记录保留',409);
  const index = indexes[0];
  if (!index) return { imported: companiesFromFiles(listing.files), indexFound: false, manifestUrl: null, libraryFolderToken, listing };
  const manifestUrl = String(index.url);
  const folderDocumentIds = directories && new Set(listing.files.filter(isCompanyDocument)
    .map(file => file.token ?? documentToken(file.url)).filter(Boolean));
  folderDocumentIds?.delete(documentToken(manifestUrl));
  const imported = parseLibraryManifest(await fetchDocumentContent(run, app, manifestUrl, { command }), {folderDocumentIds});
  return { imported, indexFound: true, manifestUrl, libraryFolderToken, listing };
}
export async function importLibrary(store, root, app, run = defaultExec, { command, driveAccess, checkScope, rediscover = false, libraryFolderToken: selectedToken } = {}) {
  const directories = scopedLibraries.get(store)?.directories;
  if (directories) {
    // A caller's cached/guessed token must never replace the configured location.
    rediscover = true;
    selectedToken = root?.locations?.library?.token;
  }
  selectedToken ??= root?.locations?.library?.token;
  if (!root?.folderToken && !selectedToken) return { status: 'skipped', imported: 0, total: library(store, root, app).companies.length, libraryFolderFound: false, indexFound: false, message: '设置已保存。目录将在首次调研时创建，创建后请再次点击“保存设置并导入”。' };
  const key = libraryKey(root, app), current = library(store, root, app);
  if (selectedToken && current.folderToken && selectedToken !== current.folderToken) {
    throw new LibraryRefreshError('LIBRARY_CHANGED', '同步期间公司目录已变化，请刷新重试', 409);
  }
  // Once the company index is known, read it directly. Folder listing needs an
  // optional drive scope that many Feishu apps do not request; importing must
  // not fail just because that one-time discovery permission is absent.
  const canUseKnownIndex = !rediscover && Boolean(current.manifestUrl) && (current.rootFolderToken === root.folderToken || Boolean(store.setting(key)) && key.startsWith('industry-library-root:'));
  let imported, indexFound, manifestUrl, libraryFolderToken = current.folderToken, listing;
  if (canUseKnownIndex) {
    manifestUrl = current.manifestUrl;
    indexFound = true;
    try {
      imported = parseLibraryManifest(await fetchDocumentContent(run, app, manifestUrl, { command }));
    } catch (error) {
      // The cached index can be deleted or replaced in Feishu. Fall through to
      // folder discovery so the user does not have to clear local state.
      if (error?.code !== 'LIBRARY_DOCUMENT_DELETED') throw error;
    }
  }
  if (imported === undefined) {
    checkDriveAccess(driveAccess);
    ({ imported, indexFound, manifestUrl, libraryFolderToken, listing } = await discoverLibrary(run, app, root, { command, libraryFolderToken: selectedToken, knownToken: directories ? undefined : current.folderToken, directories }));
  }
  imported=imported.filter(c=>!documentRemoved(store,root,app,c.url));
  const syncedAt = new Date().toISOString();
  checkScope?.();
  const latest=library(store,root,app);
  if(latest.manifestUrl!==current.manifestUrl||latest.folderToken!==current.folderToken)throw new LibraryRefreshError('LIBRARY_CHANGED','同步期间公司目录已变化，请刷新重试',409);
  const companies = mergeImportedCompanies(store, root, app, current.companies, latest.companies, imported).filter(c=>!documentRemoved(store,root,app,c.url));
  const saved = store.saveSetting(key, {
    ...current,
    ...(directories && {verifiedScope:key}),
    folderToken: libraryFolderToken ?? null,
    manifestUrl: manifestUrl ?? null,
    ...(root.folderToken ? { rootFolderToken: root.folderToken } : {}),
    companies,
    syncedAt,
    ...(imported.length ? { importedAt: syncedAt } : {}),
  });
  if (!imported.length) return { status: 'empty', imported: 0, total: saved.companies.length, libraryFolderFound: Boolean(libraryFolderToken), indexFound, syncedAt, ...(listing ? { truncated: listing.truncated } : {}), message: '设置已保存，但飞书目录中没有找到可导入的公司。' };
  const source = indexFound ? '公司索引' : '公司文档';
  return { status: 'completed', imported: imported.length, total: saved.companies.length, libraryFolderFound: Boolean(libraryFolderToken), indexFound, syncedAt, ...(listing ? { truncated: listing.truncated } : {}), message: `已从${source}导入 ${imported.length} 家公司${saved.companies.length > imported.length ? `，当前共收录 ${saved.companies.length} 家` : ''}。` };
}
export async function refreshLibrary(store, root, app, run = defaultExec, { command, driveAccess, checkScope } = {}) {
  const key = libraryKey(root, app), current = library(store, root, app);
  if (scopedLibraries.has(store) || !current.manifestUrl) {
    if (!rootToken(root) && !root.locations?.library) return current;
    const summary = await importLibrary(store, root, app, run, { driveAccess, checkScope, command });
    return { ...summary, ...library(store, root, app) };
  }
  const args = [...(app?.profile ? ['--profile', app.profile] : []), 'docs', '+fetch', '--doc', current.manifestUrl, '--doc-format', 'markdown', '--as', 'user'];
  let stdout;
  try {
    ({ stdout } = await runLark(command, args, { timeout: 20000, maxBuffer: 1024 * 1024, windowsHide: true, env: { ...process.env, LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' } }, run));
  } catch (e) {
    const error = libraryReadError(e);
    if (error.code === 'LIBRARY_DOCUMENT_DELETED' && rootToken(root)) {
      await importLibrary(store, root, app, run, { driveAccess, checkScope, command, rediscover: true });
      return library(store, root, app);
    }
    throw error;
  }
  let response;
  try { response = JSON.parse(stdout); } catch { throw new LibraryRefreshError('LIBRARY_INVALID_RESPONSE', 'Lark CLI 返回格式异常，请检查 CLI 后重试；本地已同步记录保留'); }
  if (!response.ok) {
    const error = libraryReadError({ stdout });
    if (error.code === 'LIBRARY_DOCUMENT_DELETED' && rootToken(root)) {
      await importLibrary(store, root, app, run, { driveAccess, checkScope, command, rediscover: true });
      return library(store, root, app);
    }
    throw error;
  }
  const remote = parseLibraryManifest(response.data?.document?.content);
  // A task may deliver another company while the remote fetch is in flight. Merge
  // against the latest local index and retain entries newer than this snapshot.
  checkScope?.();
  const latest = library(store, root, app);
  if (latest.manifestUrl !== current.manifestUrl || latest.folderToken !== current.folderToken) throw new LibraryRefreshError('LIBRARY_CHANGED', '同步期间公司索引已改变，请刷新重试；本地记录保留', 409);
  const localByName = new Map(latest.companies.map(c => [c.name, c]));
  const companies = remote.filter(c=>!documentRemoved(store,root,app,c.url)).map(c => {
    const local = localByName.get(c.name);
    if (local?.url===c.url && Date.parse(local.updatedAt) > Date.parse(c.updatedAt)) return local;
    const related = (local?.url===c.url ? local.taskId : undefined) ?? relatedTaskId(store,root,app,c.name,c.url);
    return { ...c, taskId: related };
  });
  const known = new Set(companies.map(c => c.name));
  // Keep only entries delivered during this request, not remotely removed entries.
  for (const local of latest.companies) if (!known.has(local.name) && !current.companies.some(c => c.name === local.name && c.updatedAt === local.updatedAt)) companies.push(local);
  return store.saveSetting(key, { ...latest, companies:companies.filter(c=>!documentRemoved(store,root,app,c.url)), syncedAt: new Date().toISOString() });
}

// Project live company work separately from the saved library. These rows are
// never persisted or offered as source documents for analysis.
export function activeCompanyCards(tasks, root, app) {
  const key = libraryKey(root, app);
  const active = new Map();
  // Store.list is newest first. Prefer ongoing work over a later queued run.
  for (const t of tasks) {
    if (!t.industry || !['queued', 'running'].includes(t.status) || !t.feishuRoot ||
        t.feishuApp?.ownerOpenId !== app?.ownerOpenId || libraryKey(t.feishuRoot, t.feishuApp) !== key) continue;
    for (const name of t.industry.companies) {
      const prior = active.get(name);
      if (prior && (prior.status === 'running' || t.status === 'queued')) continue;
      active.set(name, { name, taskId: t.id, status: t.status, stage: t.stage, reportRetry:t.reportRetry,
        dimensions: t.industry.dimensions ?? [], createdAt: t.createdAt });
    }
  }
  return [...active.values()];
}

// A batch shares a task ID. Only expose the latest attempt for each name,
// without replacing newer published work with a historical failure.
export function retryableCompanyCards(tasks, root, app, store) {
  const key = libraryKey(root, app), seen = new Set(), rows = [];
  for (const t of tasks) {
    if (!t.industry || !t.feishuRoot || t.feishuApp?.ownerOpenId !== app?.ownerOpenId ||
        libraryKey(t.feishuRoot,t.feishuApp) !== key) continue;
    for (const name of t.industry.companies) {
      if (seen.has(name)) continue;
      seen.add(name);
      if (!['failed','interrupted'].includes(t.status) || t.publication?.status === 'published') continue;
      const previous = t.industryLibrary?.companies?.find(c => c.name === name);
      if (documentDeletionState(store,root,app,previous?.url)) continue;
      rows.push({name,taskId:t.id,status:t.status,stage:t.stage,...(t.repairAction && {repairAction:t.repairAction}),reportRetry:t.reportRetry,dimensions:t.industry.dimensions ?? [],
        createdAt:t.createdAt,updatedAt:t.updatedAt,batchSize:t.industry.companies.length});
    }
  }
  return rows;
}
