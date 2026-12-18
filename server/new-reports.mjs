import { canonicalDocumentUrl, documentScope } from './document-deletion-state.mjs';

function links(delivery) {
  return [delivery?.url, delivery?.topicTotalUrl, delivery?.minutesUrl,
    ...(delivery?.companies ?? []).map(company => company.url)].filter(Boolean).map(canonicalDocumentUrl);
}

// Older agent receipts do not distinguish create from update. Compare them
// with the pre-run snapshot and previously published tasks in the same space.
export function newReceiptUrls(store, task, delivery) {
  const existing = task.initialCompanyUrls ?? links(task.industryLibrary);
  const known = new Set([task.topicDocument?.url, task.topicDailyDocument?.url,
    ...existing, ...links(task.publication?.status === 'published' ? task.publication : null)].filter(Boolean).map(canonicalDocumentUrl));
  const scope = documentScope(task.feishuRoot, task.feishuApp);
  for (const other of store.list()) {
    if (other.id === task.id || other.publication?.status !== 'published'
      || documentScope(other.feishuRoot, other.feishuApp) !== scope) continue;
    for (const link of links(other.publication)) known.add(link);
  }
  return [...new Set(links(delivery))].filter(link => !known.has(link));
}

export function isNewReport(task, url) {
  return !task.newReportUrls || task.newReportUrls.includes(canonicalDocumentUrl(url));
}
