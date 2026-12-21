import { documentRemoved } from './document-deletion-state.mjs';
import { documentToken } from './queued-save-documents.mjs';
import { topicDailyDocumentKey, topicDeletionState, topicFolderKey, topicScheduleDate, topicScheduleRequestKey, topicScope } from './topics.mjs';

// A per-topic location can change without changing the account's topic scope.
// Keep the original request immutable and give a new destination its own key.
export function dailyState(service, scope, id, date, plan) {
  const { store } = service;
  const root = service.feishuSettings(), app = service.binding?.applicationSnapshot?.();
  const location = root.locations?.[id]?.token;
  const folder = store.setting(topicFolderKey({topic:{topicId:id},feishuRoot:root,feishuApp:app}));
  const folderToken = location ?? folder?.folderToken ?? plan?.topicReference?.folderToken;

  const base = topicScheduleRequestKey(scope, id, date);
  let key = base, request = store.request(key);
  let task = request && store.get?.(request.task_id);
  const previous = task?.topicLibrary?.folderToken ?? task?.publication?.topicFolderToken;
  const moved = task?.feishuRoot && task.feishuRoot.locations?.[id]?.token !== location;
  if (moved || (previous && folderToken && previous !== folderToken)) {
    key += ':folder:' + ((moved ? location : folderToken) ?? 'default');
    request = store.request(key);
    task = request && store.get?.(request.task_id);
  }
  const priorDaily = task?.topicLibrary?.dailyFolderToken ?? task?.publication?.topicDailyFolderToken;
  if (priorDaily && folder?.dailyFolderToken && priorDaily !== folder.dailyFolderToken) {
    key += ':daily:' + folder.dailyFolderToken;
    request = store.request(key);
    task = request && store.get?.(request.task_id);
  }
  const receiptKey = 'verified-daily:' + key;
  const receipt = !request && store.setting(receiptKey);
  const deleted = topicDeletionState(store,root,app,id,folderToken ?? previous);
  const state = { key, receiptKey, request, task, root, app, folderToken, folder, deleted };
  if (deleted || topicScope(root, app) !== scope) return state;
  // A verified Drive document is a digest source only. Never create a new
  // research task, notification or synthetic success in the task history.
  if (receipt && store.setting(topicDailyDocumentKey({topic:{topicId:id,window:receipt.window},feishuRoot:root,feishuApp:app}))?.url === receipt.url &&
      receipt.folderToken === folderToken && receipt.dailyFolderToken === folder?.dailyFolderToken &&
      (!app?.appId || receipt.appId === app.appId) && (!app?.ownerOpenId || receipt.openId === app.ownerOpenId)) {
    task = { id:receiptKey, remoteOnly:true, direction:receipt.direction, topic:{topicId:id,question:receipt.question,window:receipt.window},
      scheduled:{kind:'topic',scheduledFor:receipt.scheduledFor}, feishuRoot:root, feishuApp:app,
      notificationRecipient:receipt.openId, notificationApp:{...app,appId:receipt.appId},
      status:'ready', publication:{status:'published',url:receipt.url,topicFolderToken:folderToken} };
  }
  const scheduledFor = Date.parse(task?.scheduled?.scheduledFor);
  const url = task?.publication?.url;
  const actual = task?.topicLibrary?.folderToken ?? task?.publication?.topicFolderToken;
  const daily = task?.topicLibrary?.dailyFolderToken ?? task?.publication?.topicDailyFolderToken;
  if (task?.scheduled?.kind === 'topic' && task.topic?.topicId === id && task.topic.window &&
      Number.isFinite(scheduledFor) && topicScheduleDate(new Date(scheduledFor)) === date &&
      task.feishuRoot && topicScope(task.feishuRoot, task.feishuApp) === scope &&
      task.feishuRoot.locations?.[id]?.token === location && (!folderToken || !actual || folderToken === actual) &&
      (!daily || !folder?.dailyFolderToken || daily === folder.dailyFolderToken) &&
      task.status === 'ready' && task.publication?.status === 'published' && documentToken(url) &&
      !topicDeletionState(store, root, app, id, actual, url) && !documentRemoved(store,root,app,url)) {
    state.source = task;
  }
  return state;
}

// Until publication is committed, reconcile legacy triggered IDs with the
// current plans. Include later slots and plans activated after today's slot.
export function dailyRoster(service, scope, date, day = {}, now, saved = service.topicSchedules.all()) {
  if (day.expected && (day.intent || day.creating || day.url || day.sent)) return day.expected;
  const plans = new Map(Object.values(saved).filter(p => p.scope === scope).map(p => [p.topicId,p]));
  const ids = new Set([...plans.keys(), ...day.triggered ?? [], ...day.expected ?? []]);
  const cutoff = Math.min(now, Date.parse(date + 'T00:00:00+08:00') + 86400000 - 1);
  const selected = new Map();
  for (const id of ids) {
    const plan = plans.get(id);
    const state = dailyState(service, scope, id, date, plan);
    if (state.deleted?.status === 'deleted') continue;
    const active = plan?.enabled && (!plan.activatedAt || Date.parse(plan.activatedAt) <= cutoff || state.request);
    if (!active && !state.source) continue;
    // A title is not an identity. Only collapse aliases of the same physical
    // topic, preferring the enabled plan over a retired one.
    const folder = state.folderToken ?? state.task?.topicLibrary?.folderToken ?? state.task?.publication?.topicFolderToken;
    const identity = folder ? 'folder:' + folder : 'id:' + id;
    const rank = [active ? 1 : 0, state.source ? 1 : 0, plan?.activatedAt ?? '0000', id].join('|');
    if (!selected.has(identity) || selected.get(identity).rank < rank) selected.set(identity,{id,rank});
  }
  return [...selected.values()].map(row => row.id).sort();
}
