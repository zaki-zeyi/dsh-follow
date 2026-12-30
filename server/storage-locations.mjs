import { refreshAnalysisLibrary } from './analysis.mjs';
import { z } from 'zod';
import { libraryReadError } from './library-errors.mjs';
import { folderSettings, folderTokenFromUrl } from './feishu-folder.mjs';
import { documentScope } from './document-deletion-state.mjs';
import { importLibrary, library } from './industry.mjs';
import { cloudPublications } from './cloud-publications.mjs';
import { topicCards, topicFolderKey, assertTopicAvailable } from './topics.mjs';
import { requireIdleBinding } from './binding-blockers.mjs';
import { ServiceError } from './service-error.mjs';

export const locationKey = (root, app) => 'storage-locations:' + documentScope(root.folderUrl ? root : { rootName: root.rootName }, app);

const input = z.object({
  category: z.enum(['topics','daily','weekly','internal','analysis']).optional(), scope: z.string().min(1), topicId: z.uuid().optional(),
  folderUrl: z.string().trim().max(2000).nullable(),
}).strict();

// Only allow setup from the location dialog while the original scope is still
// unresolved. A failed read must not replace the current global root.
const setup = z.object({
  scope: input.shape.scope, folderUrl: z.string().trim().min(1).max(2000),
  targetUrl: input.shape.folderUrl,
}).strict();

export async function confirmLocationRoot(service, body, { libraryRun, language } = {}) {
  const {scope, folderUrl, targetUrl} = setup.parse(body);
  const {binding, store} = service;
  const app = binding.applicationSnapshot();
  const check = () => {
    const current = service.feishuSettings();
    if (current.folderToken || documentScope(current, binding.applicationSnapshot()) !== scope)
      throw new ServiceError(409, '账号或目录已变化，请刷新后重试');
    requireIdleBinding(service, '修改存储位置');
  };
  check();
  const candidate = folderSettings({folderUrl}, language);
  if (targetUrl !== null && !folderTokenFromUrl(targetUrl))
    throw new ServiceError(400, '请提供独立的飞书文件夹链接（/drive/folder/…）');
  if (candidate.folderToken === folderTokenFromUrl(targetUrl))
    throw new ServiceError(400, '根目录和目标文件夹不能相同，请分别选择。');
  const bound = await binding.requireBound(app, { allowDeferred:false });
  check();
  try {
    await importLibrary(store, candidate, app, libraryRun, {
      command:binding.command, driveAccess:bound ?? binding.driveAccess?.(app), rediscover:true,
    });
  } catch (error) { throw libraryReadError(error); }
  check();
  const canonical = new URL(folderUrl).origin + '/drive/folder/' + candidate.folderToken;
  const root = service.setFeishuSettings({folderUrl:canonical}, language);
  return {documentScope:documentScope(root, app)};
}

export async function changeLocation(service, body, { libraryRun, publicationRun } = {}) {
  const { scope, topicId, folderUrl, category } = input.parse(body);
  if (category && topicId) throw new ServiceError(400, '请只选择一个存储位置');
  const { store, binding } = service;
  const app = binding.applicationSnapshot(), root = service.feishuSettings(app);
  const check = () => {
    const current = service.feishuSettings();
    if (documentScope(current, binding.applicationSnapshot()) !== scope ||
        JSON.stringify(current.locations) !== JSON.stringify(root.locations))
      throw new ServiceError(409, '账号或目录已变化，请刷新后重试');
    requireIdleBinding(service, '修改存储位置');
    if (topicId) assertTopicAvailable(service, { topicId }, root, app);
  };
  check();
  const token = folderTokenFromUrl(folderUrl);
  if (folderUrl !== null && (!token || token === root.folderToken))
    throw new ServiceError(400, '请提供独立的飞书文件夹链接（/drive/folder/…）');
  const locations = structuredClone(root.locations ?? {});
  const entry = token && { token, url: new URL(folderUrl).origin + '/drive/folder/' + token };
  const key = topicId || category || 'library';
  if (entry && Object.entries(locations).some(([id, v]) => id !== key && v.token === token))
    throw new ServiceError(409, '该目录已用于其他资料，请选择独立文件夹');
  await binding.requireBound(app);
  if ((topicId || category) && !root.folderToken)
    throw Object.assign(new ServiceError(409, '请先确认当前飞书根目录'), {code:'FEISHU_ROOT_REQUIRED'});
  const next = { ...root, locations };
  if (topicId) {
    const remote = await cloudPublications(service, 'topic');
    const cards = topicCards(service, remote.items);
    const card = cards.find(t => t.topic.topicId === topicId);
    if (!card) throw new ServiceError(404, '找不到该主题，请刷新后重试');
    if (entry && (cards.some(t => t.topic.topicId !== topicId && t.topicFolderToken === token)
      || library(store, root, app).folderToken === token)) throw new ServiceError(409, '该文件夹已有其他用途');
    const original = store.setting(topicFolderKey({ topic: card.topic, feishuRoot: { ...root, locations: { topics: root.locations?.topics } }, feishuApp: app }));
    if (entry && token !== original?.folderToken) locations[key] = { ...entry, question: card.topic.question,
      original: original?.folderToken ?? locations[key]?.original ?? card.topicFolderToken };
    else delete locations[key];
    const refreshed = await cloudPublications({ store, binding, cloudOnly: true, feishuSettings: () => next },
      'topic', { refresh: true, run: publicationRun });
    if (locations[key] && !refreshed.items.some(t => t.topic.topicId === key && t.topicFolderToken === token))
      throw new ServiceError(409, '无法确认该主题的目标目录，请核对文件夹');
  } else if (category) {
    if (entry) locations[key] = entry;
    else delete locations[key];
    if (category === 'analysis') {
      await refreshAnalysisLibrary(store, next, app, publicationRun, { command: binding.command });
    } else {
      await cloudPublications({ store, binding, cloudOnly: true, feishuSettings: () => next },
        category === 'topics' ? 'topic' : category, { refresh: true, run: publicationRun });
    }
  } else {
    if (entry) {
      const remote = await cloudPublications(service, 'topic');
      if (topicCards(service, remote.items).some(t => t.topicFolderToken === token))
        throw new ServiceError(409, '不能将主题目录用作公司档案目录');
      locations.library = entry;
    } else delete locations.library;
    await importLibrary(store, next, app, libraryRun, { command: binding.command, rediscover: true });
  }
  check();
  store.saveSetting(locationKey(root, app), locations);
  return { folderUrl: locations[key]?.url ?? null };
}
