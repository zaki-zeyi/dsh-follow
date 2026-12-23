import { canonicalDocumentUrl, documentScope, assertDocumentAvailable, documentDeletionState } from './document-deletion-state.mjs';
import { topicTotalTitle } from './topic-defaults.mjs';
import { assertTopicAvailable } from './topics.mjs';
import { isNewReport } from './new-reports.mjs';

// Both channels use the same set of new reports. Existing primary Feishu
// notifications cover briefings, topics, analysis and the two material links.
export function documentsFor(task, manualLinks) {
  const p = task.publication;
  if (task.topicDigest || task.status !== 'ready' || p?.target !== 'feishu' || p.status !== 'published') return [];
  const en = task.reportLanguage === 'en';
  const total = en && task.topic ? 'Initial topic report · ' + task.topic.question : task.topic?.workflowVersion === 468
    ? task.topicLibrary?.totalTitle ?? topicTotalTitle(task.topic.question) : undefined;
  const docs = new Map();
  function add(title, url, separate = false) {
    if (!url) return;
    const link = canonicalDocumentUrl(url);
    const manualOnly = !isNewReport(task,url);
    if (manualOnly && !(task.industry && separate && manualLinks?.has(link))) return;
    if (!docs.has(link)) docs.set(link,{title,url,separate,...(manualOnly && {manualOnly:true})});
  }
  if (!task.industry) {
    const fallback = en && (task.topic ? 'Daily topic report · ' + task.topic.question
      : task.briefing ? (task.briefing.kind === 'daily' ? 'Daily company report' : 'Weekly company report')
      : task.internal ? 'Transcript · ' + (p.sourceTitle || task.internal.sourceLabel)
      : task.analysis ? 'Competitor analysis' : null);
    add(task.analysisReport?.title ?? (!task.topic?.window ? total : undefined) ?? (fallback || task.report?.title || task.direction),
      p.url, !(task.analysis || task.topic || task.briefing || task.internal));
  }
  if (task.internal) add((en ? 'Meeting notes · ' : '会议纪要 · ')+(p.sourceTitle || task.direction),p.minutesUrl);
  if (task.topic) add(total ?? task.direction,p.topicTotalUrl,true);
  for (const company of p.companies ?? []) add(company.name,company.url,true);
  return [...docs.values()];
}

export function documentAvailable(s, task, url) {
  const app = s.binding?.applicationSnapshot?.();
  if (task.feishuApp && ['mode','profile','appId','ownerOpenId'].some(k => task.feishuApp[k] !== app?.[k])) return false;
  if (task.feishuRoot && s.feishuSettings &&
      documentScope(task.feishuRoot, task.feishuApp) !== documentScope(s.feishuSettings(), app)) return false;
  assertDocumentAvailable(s,task);
  if (task.topic) assertTopicAvailable(s,task.topic,task.feishuRoot,task.feishuApp);
  return !documentDeletionState(s.store,task.feishuRoot,task.feishuApp,url);
}
