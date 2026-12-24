import { folderVariants } from './default-folders.mjs';
import { SYNC_TTL_MS } from './sync-once.mjs';
import { TOPIC_FOLDER, TOPIC_FOLDERS, NESTED_TOPIC_FOLDERS, LEGACY_FLAT_TOPIC_FOLDER, TOPIC_DIGEST_FOLDER, topicScope, topicDocumentKey, topicDailyDocumentKey, topicFolderKey, topicDeletionState } from './topics.mjs';
import { digestFileDate, digestTitleDate, ownsLegacyDigestTopic } from './topic-digest-archive.mjs';
import { createHash } from 'node:crypto';
import { libraryKey, listDriveFolder } from './industry.mjs';
import { checkDriveAccess, LibraryRefreshError } from './library-errors.mjs';
import { matchingFolders, matchingDefaultFolders, driveToken, folderName, listInBatches } from './folder-identity.mjs';
import { DEFAULT_MATERIAL_DIRECTORY, LEGACY_MATERIAL_DIRECTORY, configuredMaterialDirectory, isDefaultMaterialDirectory, materialDirectoryNames } from './material-directory-names.mjs';
import { companyTrackingChildren } from './company-tracking-folders.mjs';
import { documentRemoved } from './document-deletion-state.mjs';
import { readTopicMinuteTitle } from './topic-window.mjs';

const labels = { daily: '日报', weekly: '周报', topic: '专题调研库' };
const isDocument = file => ['docx', 'doc'].includes(file.type) && /^https:\/\//.test(file.url ?? '');
const idFor = url => 'cloud-' + createHash('sha256').update(url).digest('hex').slice(0, 24);
async function readFolders(tokens, read) {
  const results = [];
  for await (const [, files] of listInBatches(tokens, read)) results.push(files);
  return results.flat();
}
const timestamp = (file, useCreation = true) => {
  const n = Number(useCreation ? file.created_time ?? file.modified_time : file.modified_time ?? file.created_time);
  return Number.isFinite(n) && n > 0 ? new Date(n > 1e12 ? n : n * 1000).toISOString() : null;
};
export function publicationCacheKey(root, app, kind, directoryName = DEFAULT_MATERIAL_DIRECTORY) {
  const custom = kind === 'topic' ? Object.entries(root.locations ?? {}).filter(([, location]) => location.question) : [];
  const selected = root.locations?.[kind === 'topic' ? 'topics' : kind];
  if (selected) custom.push([kind, selected]);
  if (kind === 'internal' && app?.ownerOpenId) custom.push(['owner', app.ownerOpenId]);
  const suffix = custom.length ? ':' + createHash('sha256').update(JSON.stringify(custom)).digest('hex') : '';
  return `cloud-publications:${libraryKey({...root, locations: undefined}, app)}:${root.folderToken ?? ''}:${kind}:${kind === 'internal' ? directoryName : ''}${kind==='topic'?':v3:'+ (app?.ownerOpenId??''):''}${suffix}`;
}

// Only cache complete parent listings. Never publish a filtered lookup as
// a full archive refresh or reuse it across a storage/account change.
export function createTopicLookup(service, run) {
  let snapshot;
  return async (question, cached, bound) => {
    const root = service.feishuSettings(), app = service.binding.applicationSnapshot();
    const key = publicationCacheKey(root, app, 'topic');
    const now = Date.now();
    const folders = snapshot?.key === key && snapshot.syncedAt === cached.syncedAt &&
      now >= snapshot.at && now - snapshot.at < SYNC_TTL_MS ? snapshot.folders : new Map();
    const list = async (token, parent = false) => {
      if (parent && folders.has(token)) return folders.get(token);
      checkDriveAccess(bound);
      const result = await listDriveFolder(run, app, token, { command: service.binding?.command });
      if (result.truncated) throw new LibraryRefreshError('LIBRARY_TOO_LARGE','专题目录过大，未能完成查重');
      if (parent) folders.set(token,result.files);
      return result.files;
    };
    const result = await readTopicPublications(service,{root,app,key,list,question});
    if (snapshot?.folders !== folders) snapshot = {key,folders,at:now,syncedAt:cached.syncedAt};
    return result;
  };
}

// Read only metadata, on tab entry/manual refresh. Polling serves the cache.
// Never re-create tasks or send notifications for a document found in Drive.
export async function cloudPublications(service, kind, { refresh = false, run, folderTokens } = {}) {
  const root = service.feishuSettings(), app = service.binding?.applicationSnapshot?.();
  const directoryName = configuredMaterialDirectory(service.store);
  const key = publicationCacheKey(root, app, kind, directoryName);
  const legacyCache = kind === 'internal' && directoryName === DEFAULT_MATERIAL_DIRECTORY
    ? publicationCacheKey(root, app, kind, LEGACY_MATERIAL_DIRECTORY) : null;
  const cached = service.store.setting(key) ?? (legacyCache && service.store.setting(legacyCache)) ?? { items: [] };
  if (!refresh || !service.cloudOnly || !root.folderToken) return {...cached,items:cached.items.filter(t=>!documentRemoved(service.store,root,app,t.publication?.url))};
  const list = async token => {
    checkDriveAccess(service.binding?.driveAccess?.(app));
    const result = await listDriveFolder(run, app, token, { command: service.binding?.command });
    if (result.truncated) throw new LibraryRefreshError('LIBRARY_TOO_LARGE', '飞书目录过大，本地记录已保留；请缩小目录后刷新');
    return result.files;
  };
  const children = async (parents, name) => [...new Set(await readFolders(parents, async parent => matchingDefaultFolders(await list(parent), name).map(driveToken)))];
  if(kind==='topic')return readTopicPublications(service,{root,app,key,list,folderTokens});
  const selected = root.locations?.[kind]?.token;
  const { flat, nested } = selected ? { flat: [], nested: [] } : await companyTrackingChildren(list, root.folderToken, { nested: kind !== 'internal' || isDefaultMaterialDirectory(directoryName) });
  const roots = [...flat, ...nested];
  let entries;
  if (kind === 'internal') {
    const folders = new Map();
    if (selected) folders.set(selected, directoryName);
    for (const name of materialDirectoryNames(directoryName)) {
      for (const file of matchingFolders(roots, name)) if (!folders.has(driveToken(file))) folders.set(driveToken(file), name);
    }
    entries = await readFolders([...folders.keys()], async token => {
      const transcripts = await children([token], '逐字稿');
      return readFolders(transcripts, async parent => (await list(parent)).map(file => ({
        file, directory: folders.get(token),
        // Only real documents listed in their parent folder can restore a local session.
        location: !file.shortcut_info && file.token && file.url?.split(/[?#]/)[0].replace(/\/$/, '').endsWith('/' + file.token)
          ? { materialFolderToken: token, reportFolderToken: parent } : undefined,
      })));
    });
  } else {
    const parents = selected ? [selected] : matchingDefaultFolders(roots, labels[kind]).map(driveToken);
    entries = (await readFolders(parents, list)).map(file => ({ file }));
  }
  const files = new Map();
  for (const entry of entries) if (!files.has(entry.file.url ?? entry.file.token)) files.set(entry.file.url ?? entry.file.token, entry);
  const items = [...files.values()].filter(({ file }) => isDocument(file)).map(({ file, directory, location }) => {
    const title = String(file.name ?? '').trim() || (labels[kind] ?? DEFAULT_MATERIAL_DIRECTORY);
    const common = { id: idFor(file.url), remoteOnly: true, direction: title, status: 'ready', createdAt: timestamp(file, kind === 'topic' || kind === 'internal'), publication: { status: 'published', url: file.url } };
    return kind === 'topic' ? {...common,topic:{question:title,sources:[],requirements:'',topicId:idFor(file.url).slice(6,14)+'-0000-4000-8000-'+createHash('sha256').update(file.url).digest('hex').slice(8,20)}} : kind === 'internal'
      ? { ...common, internal: { directoryName: directory, sourceType: 'url', source: file.url, sourceLabel: title }, publication: { ...common.publication, ...location, sourceTitle: title } }
      : { ...common, briefing: { kind, window: { display: '飞书历史报告 · 统计区间见文档' } } };
  });
  // Do not write a result fetched for an application/root that changed mid-request.
  if (publicationCacheKey(service.feishuSettings(), service.binding?.applicationSnapshot?.(), kind, configuredMaterialDirectory(service.store)) !== key)
    throw new LibraryRefreshError('LIBRARY_CHANGED', '同步期间飞书应用或目录已变化，请重新刷新', 409);

  const result = { items:items.filter(t=>!documentRemoved(service.store,root,app,t.publication?.url)), syncedAt: new Date().toISOString() };
  service.store.saveSetting(key, result);
  return result;
}

export function mergePublicationCards(local, remote) {
  const urls = new Set(local.map(t => t.publication?.url).filter(Boolean));
  return [...local, ...remote.filter(t => !urls.has(t.publication.url))];
}

async function readTopicPublications(service,{root,app,key,list,question,folderTokens}){
  const selected = root.locations?.topics?.token;
  const roots=selected ? [] : await list(root.folderToken,true);
  const parents = new Map();
  if (selected) parents.set(selected, TOPIC_FOLDER);
  for(const name of [...NESTED_TOPIC_FOLDERS,LEGACY_FLAT_TOPIC_FOLDER])
    for(const folder of matchingFolders(roots,name))if(!parents.has(driveToken(folder)))parents.set(driveToken(folder),name);
  const scope=topicScope(root,app);
  const archives=[];
  let completeArchive=true;
  const items=[],digests=new Map(),known=service.store.list().filter(t=>t.topic&&t.feishuRoot&&topicScope(t.feishuRoot,t.feishuApp)===scope),uuid=seed=>{
    const hash=createHash('sha256').update(seed).digest('hex');return hash.slice(0,8)+'-0000-4000-8000-'+hash.slice(8,20);
  };
  const record=(file,topic,extra={})=>({id:idFor(file.url),remoteOnly:true,direction:(topic.window?'专题日报 · ':'专题总报 · ')+topic.question,status:'ready',createdAt:timestamp(file),topic,...extra,publication:{status:'published',url:file.url}});
  const custom = Object.entries(root.locations ?? {}).filter(([, location]) => location.question);
  // A virtual group lists explicitly selected folders outside the default tree.
  if (custom.length) parents.set(null, TOPIC_FOLDER);
  for(const [parent,rootName] of parents){
    const files=parent === null ? custom.map(([id, v]) => ({ type:'folder', name:v.question, token:v.token, customId:id })) : await list(parent,true), nestedRoot=NESTED_TOPIC_FOLDERS.includes(rootName);
    // Keep old flat reports visible without moving documents during a read.
    for(const file of files.filter(isDocument)){
      const previous=known.find(t=>t.publication?.url===file.url);
      if (previous && root.locations?.[previous.topic.topicId]) continue;
      const topic={question:previous?.topic.question??(file.name||'历史专题').replace(/^(专题追踪|专题调研|专题总报) · /,''),sources:[],requirements:'',topicId:previous?.topic.topicId??uuid(file.url)};
      if (question && folderName(topic.question) !== question) continue;
      items.push(record(file,topic,{legacy:true,topicPath:{rootName},topicRootFolderToken:parent}));
    }
    const reservedName = folder => nestedRoot && folderVariants(TOPIC_DIGEST_FOLDER).includes(folderName(folder.name));
    const folders = question ? matchingFolders(files,question) : files.filter(file => file.type === 'folder' && !reservedName(file));
    if (!question && nestedRoot) folders.push(...matchingDefaultFolders(files, TOPIC_DIGEST_FOLDER));
    const visible=folders.filter(folder=>{
      const token=driveToken(folder);
      if (folderTokens && !folderTokens.has(token)) return false;
      if (parent === null || !custom.some(([,v]) => v.original === token || v.token === token)) return true;
      if (reservedName(folder)) completeArchive=false;
      return false;
    });
    // Read siblings in bounded batches, preserving Drive order for grouping.
    for await (const [folder,content] of listInBatches(visible,folder=>list(driveToken(folder)))){
      const token=driveToken(folder);
      const previous=known.find(t=>!t.feishuRoot.locations?.[t.topic.topicId]&&t.topic.workflowVersion===468&&[t.topicLibrary?.folderToken,t.publication?.topicFolderToken,service.store.setting(topicFolderKey(t))?.folderToken].includes(token));
      if (reservedName(folder)) {
        if (parent !== null) archives.push({token, legacy:!TOPIC_FOLDERS.includes(rootName), files:content});
        const legacy = ownsLegacyDigestTopic(service.store, root, app, token, content, known);
        let hasDigestTitles = false;
        for (const report of content) {
          const date = digestTitleDate(report);
          if (!date) continue;
          hasDigestTitles = true;
          if (!digests.has(date)) digests.set(date, new Set());
          digests.get(date).add(!legacy && digestFileDate(report) ? report.url : null);
        }
        // Treat loose files as archive extras, not a topic. Never expose a
        // mixed folder as deletable through a synthetic topic card.
        if (!legacy || hasDigestTitles) continue;
      }
      const topic={question:question ?? folder.name,sources:[],requirements:'',topicId:folder.customId??previous?.topic.topicId??uuid(token),workflowVersion:468};
      const totalFiles=content.filter(isDocument);
      if(totalFiles.length>1)throw new LibraryRefreshError('TOPIC_TOTAL_AMBIGUOUS','专题目录存在多份总报，请核对文档后刷新；本地记录保留');
      const total=totalFiles[0], dailyFolders=matchingDefaultFolders(content,'日报').map(driveToken);
      if (folder.customId && dailyFolders.length > 1)
        throw new LibraryRefreshError('TOPIC_DAILY_AMBIGUOUS','该目录存在多个日报文件夹，请先核对');
      const location={topicPath:{rootName,folderName:folder.name},topicFolderToken:token,topicRootFolderToken:parent ?? root.folderToken,dailyFolderToken:dailyFolders[0]};
      if(total)items.push(record(total,topic,location));
      else items.push({id:'folder-'+token,remoteOnly:true,direction:'专题总报 · '+topic.question,status:'ready',createdAt:timestamp(folder),topic,...location,publication:{status:'pending'}});
      if (question) continue;
      for(const daily of (await readFolders(dailyFolders,list)).filter(isDocument)){
        const name=(daily.name??'').trim();
        const precise=readTopicMinuteTitle(name);
        const range=/(\d{4}-\d{2}-\d{2})(?: 至 (\d{4}-\d{2}-\d{2}))?$/.exec(name);
        const firstDay=range?.[1]??/\d{4}-\d{2}-\d{2}/.exec(name)?.[0];
        const lastDay=range?.[2]??firstDay;
        const start=Date.parse(firstDay+'T00:00:00+08:00'), last=Date.parse(lastDay+'T00:00:00+08:00');
        const window=precise??(Number.isFinite(start)&&last>=start
          ? {start:new Date(start).toISOString(),end:new Date(last+86400000).toISOString(),display:range?.[2]?firstDay+' 至 '+lastDay:firstDay}
          : {start:'',end:'',display:'历史日报 · 统计区间见文档'});
        items.push(record(daily,{...topic,window},location));
      }
    }
  }
  if(publicationCacheKey(service.feishuSettings(),service.binding?.applicationSnapshot?.(),'topic')!==key)throw new LibraryRefreshError('LIBRARY_CHANGED','同步期间专题目录或账号已变化，请刷新重试',409);
  // A deletion recheck is partial. Do not alter the shared listing or document mappings.
  if (folderTokens) return {items};
  for(const item of items){
    if(topicDeletionState(service.store,root,app,item.topic.topicId,item.topicFolderToken,item.publication?.url))continue;
    const task={...item,feishuRoot:root,feishuApp:app};
    if(!item.topic.window&&item.publication.url){
      const docKey=topicDocumentKey(task),prior=service.store.setting(docKey);
      if(!prior?.url)service.store.saveSetting(docKey,{...prior,url:item.publication.url});
    }
    const folderKey=topicFolderKey(task),prior=service.store.setting(folderKey)??{};
    if(item.topicFolderToken&&(!prior.folderToken||prior.folderToken===item.topicFolderToken)){
      service.store.saveSetting(folderKey,{...prior,rootFolderToken:root.folderToken,folderToken:item.topicFolderToken,
        topicsFolderToken:prior.topicsFolderToken??item.topicRootFolderToken,dailyFolderToken:prior.dailyFolderToken??item.dailyFolderToken,
        rootName:item.topicPath.rootName,name:item.topicPath.folderName});
    }else if(item.legacy&&(!prior.flatFolderToken||prior.flatFolderToken===item.topicRootFolderToken)){
      service.store.saveSetting(folderKey,{...prior,rootFolderToken:root.folderToken,flatFolderToken:item.topicRootFolderToken,flatRootName:item.topicPath.rootName});
    }
    if(item.topic.window?.start&&item.publication.url){
      const docKey=topicDailyDocumentKey(task),prior=service.store.setting(docKey);
      if(!prior?.url)service.store.saveSetting(docKey,{...prior,url:item.publication.url});
    }
  }
  if (question) return {items};
  const [date, urls] = [...digests].filter(([, urls]) => urls.size === 1 && !urls.has(null)).sort(([a], [b]) => b.localeCompare(a))[0] ?? [];
  const result={items,digest:urls ? { date, url: [...urls][0] } : null,syncedAt:new Date().toISOString()};
  service.store.saveSetting(key,result);
  if (completeArchive && app?.ownerOpenId) {
    service.topicDigest?.rememberArchive?.(scope, {appId:app.appId, openId:app.ownerOpenId}, archives);
  }
  return result;
}
