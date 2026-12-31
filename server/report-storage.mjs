import { folderVariants } from './default-folders.mjs';
import { folderName, matchingFolders } from './folder-identity.mjs';
import { LIBRARY_DIRECTORY_NAMES } from './library-directory-names.mjs';
import { DEFAULT_MATERIAL_DIRECTORY, isDefaultMaterialDirectory, materialDirectoryNames } from './material-directory-names.mjs';
import { COMPANY_TRACKING_FOLDER } from './company-tracking-folders.mjs';
import { TOPIC_DIGEST_FOLDER, topicFolderRecord } from './topics.mjs';
import { NESTED_TOPIC_FOLDERS } from './topic-defaults.mjs';
import { documentToken } from './document-token.mjs';
import { ServiceError } from './service-error.mjs';

function mismatch(message = '飞书目录不属于本次存储位置，请核对当前根目录和指定文件夹') {
  throw Object.assign(new ServiceError(409, message), {diagnosticCause:'DIRECTORY_MISMATCH'});
}

// Resolve down from the configured root. Never start at an ID supplied by
// the model. Cache each complete listing only within this check.
export async function reportStorage(service, task, {library = true} = {}) {
  const root = task.feishuRoot, locations = root.locations ?? {};
  const listings = new Map(), writable = new Set(), missing = new Map();
  function list(parent) {
    if (!listings.has(parent)) listings.set(parent, service.directories.list(task.feishuApp, parent));
    return listings.get(parent);
  }
  async function child(parents, names, preferred) {
    const matches = new Set();
    for (const parent of parents) {
      if (parent == null) continue;
      const files = await list(parent);
      for (const name of names) for (const file of matchingFolders(files, name)) {
        if (file.shortcut_info || (parent && file.parent_token && file.parent_token !== parent)) mismatch();
        matches.add(file.token);
      }
    }
    if (matches.has(preferred)) return preferred;
    if (matches.size > 1) mismatch('当前存储位置存在多个同用途目录，请先指定唯一的文件夹');
    if (matches.size) return [...matches][0];
    const parent = parents[0];
    if (parent != null) missing.set(parent, [...(missing.get(parent) ?? []), ...names.map(folderName)]);
  }
  const base = root.folderToken ?? service.feishuSettings(task.feishuApp).folderToken ?? await child([''], [root.rootName]);
  const path = {folderToken:base};
  function leaf(field, token) {
    path[field] = token;
    if (token) writable.add(token);
  }
  const {topic, topicDigest, briefing, internal, industry, analysis} = task;
  if (topic || topicDigest) {
    const known = topic && topicFolderRecord(service.store, task);
    const direct = topic && locations[topic.topicId]?.token;
    // An explicitly selected topic is an independent starting point.
    const parent = locations.topics?.token ?? (direct ? known.topicsFolderToken :
      await child([base], known && !NESTED_TOPIC_FOLDERS.includes(known.rootName) ? [known.rootName] : NESTED_TOPIC_FOLDERS, known?.topicsFolderToken));
    if (topicDigest) {
      leaf('reportFolderToken', await child([parent], folderVariants(TOPIC_DIGEST_FOLDER)));
    } else if (topic.workflowVersion !== 468) {
      leaf('reportFolderToken', direct ?? parent);
    } else {
      path.topicRootFolderToken = parent;
      const token = direct ?? await child([parent], [known.name], known.folderToken);
      path.topicFolderToken = token;
      if (topic.window) leaf('topicDailyFolderToken', await child([token], folderVariants('日报'), known.dailyFolderToken));
      else leaf('topicFolderToken', token);
    }
  } else {
    let group;
    async function companyFolder(role, names) {
      if (locations[role]?.token) return locations[role].token;
      group ??= child([base], folderVariants(COMPANY_TRACKING_FOLDER));
      // Old flat layouts are valid only immediately inside this same root.
      return child([await group, base], names);
    }
    if (industry || (library && (briefing || internal)))
      leaf('libraryFolderToken', await companyFolder('library', LIBRARY_DIRECTORY_NAMES));
    if (briefing) leaf('reportFolderToken', await companyFolder(briefing.kind, folderVariants(briefing.kind === 'daily' ? '日报' : '周报')));
    if (analysis) leaf('analysisFolderToken', await companyFolder('analysis', folderVariants('友商分析')));
    if (internal) {
      const name = internal.directoryName ?? DEFAULT_MATERIAL_DIRECTORY;
      const material = locations.internal?.token ?? (isDefaultMaterialDirectory(name)
        ? await companyFolder('internal', materialDirectoryNames(name)) : await child([base], [name]));
      path.materialFolderToken = material;
      for (const [key, name] of [['sourceFolderToken','原始资料'],['reportFolderToken','逐字稿'],['minutesFolderToken','会议纪要']])
        leaf(key, await child([material], folderVariants(name)));
    }
  }
  return {path, writable, missing, list};
}

export async function verifyStoragePath(service, task, receipt, parent) {
  const {path, writable} = await reportStorage(service, task, {library:Boolean(receipt.libraryFolderToken)});
  if (!path.folderToken || !writable.has(parent)) mismatch();
  for (const [field, value] of Object.entries(path)) {
    if (receipt[field] && value !== receipt[field]) {
      // A custom topic has no implied parent in the default tree.
      if (field === 'topicRootFolderToken' && !value && task.feishuRoot.locations?.[task.topic?.topicId]?.token) continue;
      mismatch();
    }
  }
  const expected = task.industry ? path.libraryFolderToken : task.analysis ? path.analysisFolderToken :
    task.topic?.workflowVersion === 468 ? (task.topic.window ? path.topicDailyFolderToken : path.topicFolderToken) : path.reportFolderToken;
  if (parent !== expected) mismatch();
  if ((receipt.companies?.length || receipt.manifestUrl) && (!receipt.libraryFolderToken || receipt.libraryFolderToken !== path.libraryFolderToken)) mismatch();
  if (receipt.analysisManifestUrl && (!path.analysisFolderToken || receipt.analysisFolderToken !== path.analysisFolderToken)) mismatch();
  if (receipt.minutesUrl && (!path.minutesFolderToken || receipt.minutesFolderToken !== path.minutesFolderToken)) mismatch();
}

function containsDocument(files, parent, id) {
  return Boolean(id) && files.some(file => !file.shortcut_info && (!file.parent_token || file.parent_token === parent) &&
    ['doc','docx','wiki'].includes(file.type) && (file.token ?? documentToken(file.url)) === id);
}

// Persisted jobs from older versions can still carry a stale parent or URL.
export async function verifyQueuedTarget(service, task, job, url) {
  const company = job.role === 'company' || job.role === 'companyIndex';
  const {path, list} = await reportStorage(service, task, {library:company});
  const field = company ? 'libraryFolderToken' : task.analysis ? 'analysisFolderToken' :
    job.role === 'minutes' ? 'minutesFolderToken' : job.role === 'source' ? 'sourceFolderToken' :
    task.topic?.workflowVersion === 468 ? (task.topic.window ? 'topicDailyFolderToken' : 'topicFolderToken') : 'reportFolderToken';
  if (!job.parent || job.parent !== path[field]) mismatch();
  if (url && !containsDocument(await list(job.parent), job.parent, documentToken(url))) mismatch();
  service.assertStorageLocation(task);
}

// Internal admission for the task-specific CLI wrapper. Only coordinates cross
// the loopback endpoint, never the document body or credential material.
export async function checkStorageWrite(service, id, input) {
  function current() {
    const task = service.require(id), meta = service.store.terminal(input.terminalId);
    const app = service.binding.applicationSnapshot();
    if (!meta?.agentHandoff || meta.taskId !== id || task.terminalId !== meta.id || task.nativeSessionId !== meta.sessionId ||
      meta.deliveryRequestId !== input.requestId || ['mode','profile','appId','ownerOpenId'].some(k => task.feishuApp?.[k] !== app[k]))
      mismatch('任务或飞书账号已变化，请从工作台重新发起');
    service.assertStorageLocation(task);
    return task;
  }
  const task = current();
  const {writable, missing, list} = await reportStorage(service, task);
  if (input.action === 'folder') {
    if (!missing.get(input.target)?.includes(folderName(input.name))) mismatch('请复用本次存储位置已有的目录，仅可在指定上级目录创建缺少的文件夹');
  } else if (input.action === 'update') {
    const token = documentToken(input.target) ?? input.target;
    let found = false;
    for (const parent of writable) {
      found = containsDocument(await list(parent), parent, token);
      if (found) break;
    }
    if (!found) mismatch('文档不在本次存储位置，已停止更新');
  } else if (!writable.has(input.target)) mismatch();
  current();
  return {ok:true};
}
