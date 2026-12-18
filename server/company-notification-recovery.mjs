import { readFileSync } from 'node:fs';
import { canonicalDocumentUrl, documentScope } from './document-deletion-state.mjs';
import { isNewReport } from './new-reports.mjs';

// Older retries replaced the original library snapshot. A failed turn can
// establish that this task already had the link, but cannot authorize a send.
function earlierReceipt(store, task, company) {
  for (const run of task.runs.slice(0, -1)) {
    if (run.status !== 'failed' || !run.terminalId) continue;
    const meta = store.terminal(run.terminalId);
    if (!meta?.agentHandoff || meta.taskId !== task.id || meta.sessionId !== run.sessionId ||
        meta.lastTurnReason !== 'completed' || meta.turnSequence !== run.failedTurnSequence ||
        !meta.deliveryPath || !meta.deliveryRequestId) continue;
    try {
      const text = readFileSync(meta.deliveryPath, 'utf8');
      if (text.length > 524288) continue;
      const receipt = JSON.parse(text.replace(/^\uFEFF/, ''));
      if (receipt.requestId === meta.deliveryRequestId && receipt.status === 'partial' &&
          receipt.folderToken === task.publication.folderToken &&
          receipt.libraryFolderToken === task.publication.libraryFolderToken &&
          receipt.manifestUrl === task.publication.manifestUrl &&
          receipt.companies?.some(c => c.name === company.name && c.url === company.url)) return true;
    } catch { /* An unreadable historical receipt grants no manual action. */ }
  }
  return false;
}

// Store.list is newest first. Only the first published task in the same
// workspace may offer a manual resend, never an unrelated update of that file.
export function missedCompanyLinks(store, tasks) {
  const result = new Map(), claimed = new Set();
  for (const task of [...tasks].reverse()) {
    if (task.status !== 'ready' || task.publication?.status !== 'published') continue;
    const scope = documentScope(task.feishuRoot, task.feishuApp);
    for (const company of task.publication.companies ?? []) {
      const link = canonicalDocumentUrl(company.url), key = JSON.stringify([scope,link]);
      if (!link || claimed.has(key)) continue;
      claimed.add(key);
      if (!task.industry?.companies?.includes(company.name) || task.initialCompanyUrls ||
          !task.nativeSession || task.publication.owner !== 'agent' || !(task.runs?.length > 1) ||
          isNewReport(task, link) || !earlierReceipt(store,task,company)) continue;
      if (!result.has(task.id)) result.set(task.id,new Set());
      result.get(task.id).add(link);
    }
  }
  return result;
}
