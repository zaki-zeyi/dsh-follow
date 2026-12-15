import { TOPIC_FOLDER, LEGACY_TRACKING_FOLDER, topicFolderKey, topicRootKey, topicDocumentKey, topicFolderRecord, topicTotalDocument } from './topics.mjs';
import { legacyTotalTitle, topicTotalTitle } from './topic-defaults.mjs';
import { createHash } from 'node:crypto';
import { runLark } from './lark-cli.mjs';
import { folderCacheKey } from './feishu-folder.mjs';
import { listDriveFolder, importLibrary, library } from './industry.mjs';
import { analysisKey, analysisLibrary } from './analysis.mjs';
import { briefingKey, labelFor } from './briefings.mjs';
import { internalFolderKey } from './internal-materials.mjs';
import { recordTrace } from './connection-trace.mjs';
import { classifyFeishuError } from './feishu-monitor.mjs';
import { folderName, matchingFolders, preferredFolder } from './folder-identity.mjs';
import { actualFolders, COMPANY_TRACKING_FOLDER, companyTrackingChildren, trackingParent } from './company-tracking-folders.mjs';
import { documentScope } from './document-deletion-state.mjs';
import { ambiguousLibraryFolder, LIBRARY_DIRECTORY, LIBRARY_DIRECTORY_NAMES, selectLibraryFolder } from './library-directory-names.mjs';
import { DEFAULT_FEISHU_ROOT_NAME, LEGACY_FEISHU_ROOT_NAME } from './product.mjs';
import { DEFAULT_MATERIAL_DIRECTORY, LEGACY_MATERIAL_DIRECTORY, isDefaultMaterialDirectory, materialDirectoryNames } from './material-directory-names.mjs';

const failure = (code, message) => Object.assign(new Error(message), { code, status: 409 });
const tokenOf = file => file.shortcut_info?.target_token ?? file.token;
const typeOf = file => file.shortcut_info?.target_type ?? file.type;
const keyFor = (parent, name, app) => 'feishu-directory:' + createHash('sha256').update(JSON.stringify([
  // Child tokens identify the actual shared parent, independently of account,
  // application, display name, or the machine's old profile cache.
  parent || [app?.profile, app?.appId, app?.ownerOpenId], name,
])).digest('hex');
export function forgetTopicDirectory(store,parent,name,token){if(parent&&name)store.deleteSetting(keyFor(parent,name,{}));if(token)store.deleteDirectoryToken(token);}

export function uniqueFolder(files, name, knownToken) {
  return preferredFolder(files, name, knownToken);
}

export class FeishuDirectories {
  constructor(store, { command = 'lark-cli', run } = {}) {
    this.store = store; this.command = command; this.run = run; this.pending = new Map();
  }
  async json(app, args) {
    const selected = [...(app?.profile ? ['--profile', app.profile] : []), ...args];
    let response;
    try {
      const result = await runLark(this.command, selected, {
        timeout: 20000, maxBuffer: 1024 * 1024, windowsHide: true,
        env: { ...process.env, LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' },
      }, this.run);
      response = JSON.parse(typeof result === 'string' ? result : result.stdout);
    } catch (cause) {
      throw Object.assign(failure(classifyFeishuError(cause), '飞书目录创建未确认，请检查 CLI 或网络后重试；不会盲目重复创建'), { cause, notStarted: cause.code === 'ENOENT' });
    }
    if (response.ok === false || response.code && Number(response.code) !== 0) throw Object.assign(failure('FOLDER_REQUEST_FAILED', '飞书目录操作被拒绝，请检查权限后重试'), { rejected: true });
    return response.data ?? response;
  }
  async list(app, parent) {
    const listing = await listDriveFolder(this.run, app, parent, { command: this.command });
    if (listing.truncated) throw failure('FOLDER_LIST_INCOMPLETE', '飞书目录未读取完整，无法确认同名目录是否存在；未创建文件夹');
    return listing.files;
  }
  // Resolve an existing root in the selected application's authorized Drive.
  async findDefaultRoot(app, configuredName) {
    const names = configuredName ? [configuredName] : [LEGACY_FEISHU_ROOT_NAME, DEFAULT_FEISHU_ROOT_NAME];
    const files = await this.list(app, '');
    for (const rootName of names) {
      const cached = this.store.setting(keyFor('', rootName, app));
      const existing = uniqueFolder(files, rootName, cached?.token);
      if (existing) return { rootName, folderToken: tokenOf(existing) };
      if (cached?.pending) throw failure('FOLDER_CREATE_UNCONFIRMED', `【${rootName}】上次创建结果尚未确认，请先在飞书核对；不会重复创建`);
    }
    return null;
  }
  async folder(app, parent, name, signal, provenToken, acceptedNames = [name], selectExisting, verifyCached = false) {
    const key = keyFor(parent, name, app);
    signal?.throwIfAborted();
    const prior = this.pending.get(key);
    if (prior) {
      await prior.catch(() => {});
      return this.folder(app, parent, name, signal, provenToken, acceptedNames, selectExisting, verifyCached);
    }
    const job = this.resolveFolder(key, app, parent, name, signal, provenToken, acceptedNames, selectExisting, verifyCached);
    this.pending.set(key, job);
    try { return await job; }
    finally { this.pending.delete(key); }
  }
  async resolveFolder(key, app, parent, name, signal, provenToken, acceptedNames, selectExisting, verifyCached) {
    const candidates = acceptedNames.map(label => ({ label, cached: this.store.setting(keyFor(parent, label, app)) }));
    signal?.throwIfAborted();
    // For a renamed feature the task's same-root snapshot wins over a cache
    // under either name; the snapshot does not prove the current title.
    if (provenToken && candidates.length > 1) return provenToken;
    // Only these parent-scoped records may bypass lookup, under either name.
    const confirmed = candidates.filter(candidate => candidate.cached?.token);
    if (selectExisting && new Set(confirmed.map(candidate => candidate.cached.token)).size > 1) throw ambiguousLibraryFolder();
    if (confirmed.length && !verifyCached) return confirmed[0].cached.token;
    if (provenToken) { this.store.saveSetting(key, { token: provenToken }); return provenToken; }
    const files = await this.list(app, parent);
    signal?.throwIfAborted();
    let existing, existingName;
    if (selectExisting) {
      existing = selectExisting(files);
      if (existing) existingName = folderName(existing.name);
    } else for (const { label } of candidates) {
      existing = uniqueFolder(files, label);
      if (existing) { existingName = label; break; }
    }
    if (existing) {
      const token = tokenOf(existing);
      if (!token) throw failure('FOLDER_INVALID_RESPONSE', '飞书已有目录缺少 ID，未新建文件夹');
      this.store.saveSetting(keyFor(parent, existingName, app), { token }); return token;
    }
    if (verifyCached && confirmed.length) throw failure('FOLDER_CHANGED', `未找到已确认的【${name}】实际目录；不会创建替代目录`);
    const unresolved = candidates.find(candidate => candidate.cached?.pending);
    if (unresolved) throw failure('FOLDER_CREATE_UNCONFIRMED', `【${unresolved.label}】上次创建结果尚未确认，请先在飞书核对；不会重复创建`);
    // Persist intent before a non-idempotent call. A timeout or a crashed host
    // must not turn the next retry into another create request.
    this.store.saveSetting(key, { pending: true });
    let created;
    try { created = await this.json(app, ['drive', '+create-folder', ...(parent ? ['--folder-token', parent] : []), '--name', name, '--as', 'user', '--json']); }
    catch (error) {
      // A spawn failure or explicit API rejection proves no create completed.
      // Network timeouts, malformed output and process crashes do not.
      if (error.notStarted || error.rejected) this.store.saveSetting(key, null);
      throw error;
    }
    const token = created.folder_token ?? created.token;
    if (!token || typeof token !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(token)) throw failure('FOLDER_CREATE_UNCONFIRMED', `【${name}】创建响应缺少有效 ID，请先在飞书核对；不会重复创建`);
    this.store.saveSetting(key, { token });
    signal?.throwIfAborted();
    return token;
  }
  async companyFolder(app, root, name, signal, provenToken, acceptedNames = [name]) {
    signal?.throwIfAborted();
    if (provenToken) return provenToken;
    const legacy = acceptedNames.map(label => [label, this.store.setting(keyFor(root, label, app))]);
    const confirmed = [...new Set(legacy.map(([, value]) => value?.token).filter(Boolean))];
    if (name === LIBRARY_DIRECTORY && confirmed.length > 1) throw ambiguousLibraryFolder();
    if (confirmed.length) return confirmed[0];
    const { flat, nested, parent } = await companyTrackingChildren(token => this.list(app, token), root);
    signal?.throwIfAborted();
    const newChild = files => {
      const actual = actualFolders(files);
      let existing;
      if (name === LIBRARY_DIRECTORY) existing = selectLibraryFolder(actual);
      else {
        const matches = acceptedNames.flatMap(label => matchingFolders(actual, label));
        if (new Set(matches.map(tokenOf)).size > 1) throw failure('FOLDER_AMBIGUOUS', `【公司追踪】下存在多个【${name}】目录，请先核对；不会新建`);
        existing = matches[0];
      }
      if (!existing && acceptedNames.some(label => matchingFolders(files, label).length)) throw failure('FOLDER_CHANGED', `【公司追踪】下的【${name}】是快捷方式；不会写入或新建`);
      return existing;
    };
    // Keep existing flat-layout policies, but don't choose between two layouts
    // if each has a candidate and neither has been proven for this feature.
    const flatChild = name === LIBRARY_DIRECTORY ? selectLibraryFolder(flat) : acceptedNames.map(label => uniqueFolder(flat, label)).find(Boolean);
    const nestedChild = newChild(nested);
    if (flatChild && nestedChild && tokenOf(flatChild) !== tokenOf(nestedChild)) {
      if (name === LIBRARY_DIRECTORY) throw ambiguousLibraryFolder();
      throw failure('FOLDER_AMBIGUOUS', `旧位置和【${COMPANY_TRACKING_FOLDER}】下都有【${name}】目录，请先核对；不会新建`);
    }
    if (!flatChild) {
      const unresolved = legacy.find(([label, value]) => value?.pending && !matchingFolders(flat, label).length);
      if (unresolved) throw failure('FOLDER_CREATE_UNCONFIRMED', `【${unresolved[0]}】上次创建结果尚未确认，请先在飞书核对；不会重复创建`);
    }
    const existing = flatChild ?? nestedChild;
    if (existing) {
      const token = tokenOf(existing);
      this.store.saveSetting(keyFor(flatChild ? root : tokenOf(parent), folderName(existing.name), app), { token });
      return token;
    }
    const groupToken = parent ? tokenOf(parent) : await this.folder(app, root, COMPANY_TRACKING_FOLDER, signal, undefined,
      [COMPANY_TRACKING_FOLDER], files => {
        const actual = trackingParent(files);
        if (!actual && matchingFolders(files, COMPANY_TRACKING_FOLDER).length) throw failure('FOLDER_CHANGED', '【公司追踪】是快捷方式，不能用于建立新的公司追踪目录');
        return actual;
      }, true);
    return this.folder(app, groupToken, name, signal, undefined, acceptedNames, newChild, true);
  }
  async materialFolder(app, parent, name, signal, provenToken) {
    if (!isDefaultMaterialDirectory(name)) return this.folder(app, parent, name, signal, provenToken);
    return this.companyFolder(app, parent, DEFAULT_MATERIAL_DIRECTORY, signal, provenToken, materialDirectoryNames(name));
  }
  async index(app, folderToken, name) {
    const matches = (await this.list(app, folderToken)).filter(f => ['doc', 'docx', 'wiki'].includes(typeOf(f)) && String(f.name).replace(/\.(docx?|md)$/i, '') === name);
    if (matches.length > 1) throw failure('FOLDER_INDEX_AMBIGUOUS', `【${name}】存在多个同名索引，请先核对；不会重复创建索引`);
    if (matches.length && !/^https:\/\//.test(matches[0].url ?? '')) throw failure('FOLDER_INVALID_RESPONSE', `已有【${name}】缺少文档链接，请先核对`);
    return matches[0]?.url ?? null;
  }
  async prepare(task, signal) {
    const started = Date.now(), details = { taskId: task.id, appId: task.feishuApp?.appId, phase: 'directory_resolution' };
    recordTrace(this.store, 'feishu.directories.started', { ...details, status: 'started' });
    try {
      await this.resolve(task, signal);
      recordTrace(this.store, 'feishu.directories.finished', { ...details, status: 'completed', durationMs: Date.now() - started });
    } catch (error) {
      recordTrace(this.store, 'feishu.directories.failed', { ...details, status: 'failed', code: error.code ?? classifyFeishuError(error), durationMs: Date.now() - started }, 'error');
      throw error;
    }
  }
  async resolve(task, signal) {
    const app = task.feishuApp, store = this.store;
    const root = task.feishuRoot;
    signal?.throwIfAborted();
    const legacyRoot = !root.folderToken && store.setting(folderCacheKey(root));
    if (legacyRoot?.owner && !store.setting(keyFor('', root.rootName, app))) store.saveSetting(keyFor('', root.rootName, app), { pending: true });
    root.folderToken ??= await this.folder(app, '', root.rootName, signal);
    delete root.creationUncertain;
    if (!root.folderUrl) store.saveSetting(folderCacheKey(root), { folderToken: root.folderToken });
    const get = (parent, name, provenToken) => this.folder(app, parent, name, signal, provenToken);
    const proven = (record, field, receiptField, accepts) => record?.[field] && (
      record.rootFolderToken === root.folderToken || !record.rootFolderToken && (store.list?.() ?? []).some(old =>
        old.feishuRoot?.folderToken === root.folderToken && documentScope(old.feishuRoot, old.feishuApp) === documentScope(root, app) &&
        accepts(old) && old.publication?.[receiptField] === record[field])
    ) ? record[field] : undefined;
    if (task.industry || task.briefing || task.internal) {
      const current = library(store, root, app);
      // library() only returns an index proven to this actual root token.
      const token = root.locations?.library?.token ?? await this.companyFolder(app, root.folderToken, LIBRARY_DIRECTORY, signal,
        current.folderToken, LIBRARY_DIRECTORY_NAMES);
      if (current.folderToken !== token || !current.manifestUrl) {
        await importLibrary(store, root, app, this.run, { command: this.command, rediscover: true, libraryFolderToken: token });
      }
      task.industryLibrary = library(store, root, app);
    }
    if (task.briefing) {
      const previous = store.setting(briefingKey(task));
      const folderToken = root.locations?.[task.briefing.kind]?.token ?? await this.companyFolder(app, root.folderToken, labelFor(task.briefing.kind), signal, proven(previous, 'folderToken', 'reportFolderToken', old => !old.feishuRoot?.locations?.[task.briefing.kind] && old.briefing?.kind === task.briefing.kind));
      task.briefingLibrary = store.saveSetting(briefingKey(task), { rootFolderToken: root.folderToken, folderToken });
    }
    if (task.analysis) {
      const current = analysisLibrary(store, root, app);
      const folderToken = root.locations?.analysis?.token ?? await this.companyFolder(app, root.folderToken, '友商分析', signal, proven(current, 'folderToken', 'analysisFolderToken', old => !old.feishuRoot?.locations?.analysis && Boolean(old.analysis)));
      const manifestUrl = current.folderToken === folderToken && current.manifestUrl || await this.index(app, folderToken, '分析报告索引');
      const latest = analysisLibrary(store, root, app);
      const same = latest.folderToken === folderToken;
      task.analysisIndex = store.saveSetting(analysisKey(root, app), { ...(same ? latest : { reports: [] }), rootFolderToken: root.folderToken, folderToken, manifestUrl: same && latest.manifestUrl || manifestUrl });
    }
    if(task.topic){
      const key=topicFolderKey(task), previous=topicFolderRecord(store,task);
      const {rootName}=previous;
      if(task.topic.workflowVersion!==468){
        const folderToken=root.locations?.topics?.token??previous.folderToken??await get(root.folderToken,rootName);
        const record={...store.setting(key),rootFolderToken:root.folderToken,flatFolderToken:folderToken,flatRootName:rootName};
        store.saveSetting(key,record);
        task.topicLibrary={rootName,rootFolderToken:root.folderToken,folderToken};
      }else{
        const parentKey=topicRootKey(task,rootName),parent=store.setting(parentKey);
        // Never let a same-name folder or the current default supersede an
        // already confirmed path for this topic, even across a restart.
        const topicsFolderToken=root.locations?.topics?.token??previous.topicsFolderToken??previous.flatFolderToken??(parent?.rootFolderToken===root.folderToken?parent.folderToken:undefined)
          ??await get(root.folderToken,rootName);
        if(!previous.topicsFolderToken)store.saveSetting(parentKey,{rootFolderToken:root.folderToken,folderToken:topicsFolderToken});
        const folderToken=previous.folderToken??await get(topicsFolderToken,previous.name);
        const dailyFolderToken=previous.dailyFolderToken??await get(folderToken,'日报');
        task.topicLibrary=store.saveSetting(key,{...previous,rootFolderToken:root.folderToken,topicsFolderToken,folderToken,dailyFolderToken});
        if(!task.topic.window&&!topicTotalDocument(store,task).url){
          let url;
          if(rootName===TOPIC_FOLDER||rootName===LEGACY_TRACKING_FOLDER) url=await this.index(app,folderToken,topicTotalTitle(task.topic.question))??await this.index(app,folderToken,legacyTotalTitle(task.topic.question,rootName))??await this.index(app,folderToken,'总报');
          else {
            const totals=(await this.list(app,folderToken)).filter(f=>['doc','docx','wiki'].includes(typeOf(f)));
            if(totals.length>1)throw failure('TOPIC_TOTAL_AMBIGUOUS','专题目录存在多份总报，请核对文档；未新建总报');
            if(totals.length&&!/^https:\/\//.test(totals[0].url??''))throw failure('FOLDER_INVALID_RESPONSE','已有总报缺少文档链接，请先核对');
            url=totals[0]?.url;
          }
          if(url)store.saveSetting(topicDocumentKey(task),{url});
        }
      }
    }
    if (task.internal) {
      const name = task.internal.directoryName ?? LEGACY_MATERIAL_DIRECTORY, previous = store.setting(internalFolderKey(task));
      const oldMaterial = proven(previous, 'materialFolderToken', 'materialFolderToken', old => !old.feishuRoot?.locations?.internal && old.internal && (old.internal.directoryName ?? LEGACY_MATERIAL_DIRECTORY) === name);
      const materialFolderToken = root.locations?.internal?.token ?? await this.materialFolder(app, root.folderToken, name, signal, oldMaterial);
      const trustedChildren = oldMaterial === materialFolderToken;
      const sourceFolderToken = await get(materialFolderToken, '原始资料', trustedChildren && previous?.sourceFolderToken || undefined);
      const transcriptFolderToken = await get(materialFolderToken, '逐字稿', trustedChildren && previous?.transcriptFolderToken || undefined);
      const minutesFolderToken = await get(materialFolderToken, '会议纪要', trustedChildren && previous?.minutesFolderToken || undefined);
      task.internalFolders = store.saveSetting(internalFolderKey(task), { rootFolderToken: root.folderToken, materialFolderToken, sourceFolderToken, transcriptFolderToken, minutesFolderToken });
    }
    signal?.throwIfAborted();
  }
}
