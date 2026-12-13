import { documentToken } from './queued-save-documents.mjs';
import { topicDeletionState, topicDocumentKey, topicFolderKey, topicScope } from './topics.mjs';
import { topicTimePattern } from './topic-window.mjs';

const sameOwner = (identity, app) => identity?.appId === app.appId && identity?.openId === app.ownerOpenId;

function originalNotificationOwner(task) {
  const receipt = task.notification;
  // A manual resend can redirect notificationApp and notificationRecipient.
  // Only a delivery using the original task's key proves the original owner.
  if (task.scheduled?.kind === 'topic' && receipt?.status === 'sent' &&
      receipt.idempotencyKey === task.id && receipt.appId && receipt.recipient) {
    return { appId: receipt.appId, openId: receipt.recipient };
  }
}

export function topicScheduleReference(store, task) {
  const folder = store.setting(topicFolderKey(task));
  const url = store.setting(topicDocumentKey(task))?.url;
  return { folderToken: folder?.folderToken, document: documentToken(url) };
}

export function rebindCandidates(store, plans, root, app, scope) {
  const tasksByTopic = new Map();
  for (const task of store.list()) {
    if (!task.topic || task.feishuRoot?.folderToken !== root.folderToken) continue;
    const key = topicScope(task.feishuRoot, task.feishuApp) + ':' + task.topic.topicId;
    if (!tasksByTopic.has(key)) tasksByTopic.set(key, []);
    tasksByTopic.get(key).push(task);
  }
  const candidates = [];
  for (const [key, plan] of Object.entries(plans)) {
    if (!plan.enabled || !plan.record?.id || !plan.sessionId || plan.scope === scope || !topicTimePattern.test(plan.time) ||
        key !== plan.scope + ':' + plan.topicId) continue;
    const tasks = tasksByTopic.get(key) ?? [];
    const owners = tasks.flatMap(task => [
      task.feishuApp?.appId && task.feishuApp.ownerOpenId &&
        { appId: task.feishuApp.appId, openId: task.feishuApp.ownerOpenId },
      originalNotificationOwner(task),
    ]).filter(Boolean);
    if (plan.bindingIdentity) {
      if (plan.bindingIdentity.rootToken !== root.folderToken) continue;
      owners.push(plan.bindingIdentity);
    }
    if (!owners.length || owners.some(owner => !sameOwner(owner, app))) continue;
    if (store.setting('topic-deletion:' + key)) continue;

    const folders = new Set(), documents = new Set();
    if (plan.bindingIdentity) {
      if (plan.topicReference?.folderToken) folders.add(plan.topicReference.folderToken);
      if (plan.topicReference?.document) documents.add(plan.topicReference.document);
    }
    for (const task of tasks) {
      const url = task.publication?.status === 'published' ? task.publication.url : undefined;
      const reference = topicScheduleReference(store, task);
      const folder = task.topicLibrary?.folderToken ?? task.publication?.topicFolderToken ?? reference.folderToken;
      if (topicDeletionState(store, task.feishuRoot, task.feishuApp, plan.topicId, folder, url)) continue;
      if (folder) folders.add(folder);
      const document = documentToken(url) ?? reference.document;
      if (document) documents.add(document);
    }
    if (folders.size || documents.size) candidates.push({ key, plan, folders, documents });
  }
  return candidates;
}

export function matchReboundTopics(candidates, cards, remote) {
  const visibleFolders = new Set(remote.map(task => task.topicFolderToken).filter(Boolean));
  const visibleDocuments = new Set(remote.map(task => documentToken(task.publication?.url)).filter(Boolean));
  const matches = new Map();
  for (const candidate of candidates) {
    const found = cards.filter(card =>
      (visibleFolders.has(card.topicFolderToken) && candidate.folders.has(card.topicFolderToken)) ||
      [card.totalReport, ...card.dailyReports].some(report => {
        const document = documentToken(report?.publication?.url);
        return visibleDocuments.has(document) && candidate.documents.has(document);
      }));
    if (found.length !== 1 || found[0].deletion) continue;
    const card = found[0];
    const id = card.topic.topicId;
    if (matches.has(id)) matches.set(id, null);
    else matches.set(id, { ...candidate, card });
  }
  return [...matches.values()].filter(Boolean);
}
