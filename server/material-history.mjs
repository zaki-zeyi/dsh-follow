import { cardTask } from './native-progress.mjs';
import { documentScope, documentRemoved, taskDocumentDeletion } from './document-deletion-state.mjs';

// A receipt and a Drive listing can use different Feishu subdomains or share links.
function documentId(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        !/(^|\.)(feishu\.cn|larksuite\.com)$/.test(url.hostname)) return;
    return /^\/(docx|docs)\/([A-Za-z0-9_-]{1,200})\/?$/.exec(url.pathname)?.slice(1).join('/');
  } catch { return; }
}

function safeSource(value) {
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return value;
  } catch { /* An old task may not have an uploaded original. */ }
}

// Default CLI tasks predate account-scoped profiles. Only the ORIGINAL app
// and recipient are evidence of identity, never a later notification retry.
function legacyReceipt(task, root, app) {
  const old = task.feishuApp;
  return task.status === 'ready' && task.publication?.status === 'published' &&
    old?.mode === 'default' && !old.appId && !old.profile && !old.ownerOpenId &&
    app?.appId && app.ownerOpenId && task.notificationApp?.appId === app.appId &&
    task.notificationRecipient === app.ownerOpenId &&
    (!task.notificationApp.ownerOpenId || task.notificationApp.ownerOpenId === app.ownerOpenId) &&
    root.folderToken && task.feishuRoot?.folderToken === root.folderToken &&
    (!task.feishuRoot.applicationOwnerOpenId || task.feishuRoot.applicationOwnerOpenId === app.ownerOpenId) &&
    (!task.publication.folderToken || task.publication.folderToken === root.folderToken);
}

function localCard({ id, direction, status, stage, createdAt, updatedAt, internal, publication, notification, error, repairAction, reportRetry, materialTitle }) {
  return { id, direction, status, stage, createdAt, updatedAt, internal, publication, notification, error, repairAction, reportRetry, materialTitle };
}

function restoreCard(remote, task) {
  const receipt = task.publication;
  const folders = task.internalFolders;
  const material = receipt.materialFolderToken ?? folders?.materialFolderToken;
  const transcript = receipt.reportFolderToken ?? folders?.transcriptFolderToken;
  if (!material || material !== remote.publication.materialFolderToken ||
      !transcript || transcript !== remote.publication.reportFolderToken) return remote;
  const minutes = documentId(receipt.minutesUrl);
  const original = safeSource(receipt.sourceMaterialUrl ?? (task.internal.sourceType === 'url' ? task.internal.source : undefined));
  // Keep the cloud ID for deletion and never reassign the old task, enable
  // notification retries, expose its local path, or persist links in Drive cache.
  return {
    ...remote,
    createdAt: task.createdAt ?? remote.createdAt,
    materialTitle: task.materialTitle,
    sessionTaskId: task.nativeSession && task.nativeSessionId ? task.id : undefined,
    publication: {
      ...remote.publication,
      sourceTitle: receipt.sourceTitle || task.internal.sourceLabel || remote.publication.sourceTitle,
      minutesUrl: minutes && minutes !== documentId(receipt.url) ? receipt.minutesUrl : undefined,
      sourceMaterialUrl: original,
    },
  };
}

export function materialCards(store, root, app, remote) {
  const scope = documentScope(root, app);
  const local = [], known = new Set(), legacy = new Map();
  for (const task of store.list()) {
    if (!task.internal || task.feishuRoot?.locations?.internal?.token !== root.locations?.internal?.token) continue;
    const url = task.publication?.url;
    const id = documentId(url);
    if (documentScope(task.feishuRoot, task.feishuApp) === scope) {
      if (taskDocumentDeletion(store, task)?.status === 'deleted' || documentRemoved(store, root, app, url)) continue;
      local.push(localCard(cardTask(store, task)));
      if (url) known.add(id ?? url);
    } else if (id && legacyReceipt(task, root, app) && !taskDocumentDeletion(store, task)) {
      // Ambiguous receipts must never pick a session by title, time or array order.
      legacy.set(id, legacy.has(id) ? null : task);
    }
  }
  for (const card of remote) {
    const url = card.publication.url;
    const id = documentId(url);
    if (known.has(id ?? url) || documentRemoved(store, root, app, url)) continue;
    known.add(id ?? url);
    const task = legacy.get(id);
    local.push(task ? restoreCard(card, task) : card);
  }
  return local;
}
