import { folderVariants } from './default-folders.mjs';
import { driveToken, driveType, folderName, matchingFolders, matchingDefaultFolders, listInBatches } from './folder-identity.mjs';
import { documentToken } from './queued-save-documents.mjs';
import { ServiceError } from './service-error.mjs';
import { legacyTotalTitle, topicTotalTitle } from './topic-defaults.mjs';
import { LEGACY_TOPIC_FOLDER, LEGACY_TRACKING_FOLDER, NESTED_TOPIC_FOLDERS, TOPIC_DIGEST_FOLDER, TOPIC_FOLDER, topicFolderKey, topicScope } from './topics.mjs';

const isDocument = file => ['docx', 'doc', 'wiki'].includes(driveType(file));
const dateInTitle = /^汇总日报 · (\d{4}-\d{2}-\d{2})(?:\.docx?)?$/i;
const legacyTitles = new Set(folderVariants(TOPIC_DIGEST_FOLDER).flatMap(name => [
  topicTotalTitle(name), legacyTotalTitle(name), legacyTotalTitle(name, LEGACY_TOPIC_FOLDER),
  legacyTotalTitle(name, LEGACY_TRACKING_FOLDER), '总报', '专题总报 · ' + name, '专题调研 · ' + name, name,
]));

export function isDigestDate(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const time = Date.parse(date);
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(date + 'T');
}

export function digestTitleDate(file) {
  if (!isDocument(file)) return;
  const date = dateInTitle.exec(folderName(file.name))?.[1];
  if (isDigestDate(date)) return date;
}

export function digestFileDate(file) {
  if (documentToken(file.url)) return digestTitleDate(file);
}

// A legacy topic must have positive ownership or a recognizable topic layout.
// Arbitrary files do not establish ownership of the reserved digest archive.
export function ownsLegacyDigestTopic(store, root, app, token, files, tasks = store.list()) {
  const scope = topicScope(root, app);
  return Boolean(token && tasks.some(task => task.topic && task.feishuRoot && !task.remoteOnly && topicScope(task.feishuRoot, task.feishuApp) === scope &&
    [task.topicLibrary?.folderToken, task.publication?.topicFolderToken, store.setting(topicFolderKey(task))?.folderToken].includes(token))) ||
    files.some(file => (driveType(file) === 'folder' && folderVariants('日报').includes(folderName(file.name))) ||
      (isDocument(file) && legacyTitles.has(folderName(file.name).replace(/\.docx?$/i, ''))));
}

export function digestArchiveConflict(code, message) {
  return Object.assign(new ServiceError(409, message), { code });
}

export function assertDigestArchive(store, root, app, token, files) {
  if (ownsLegacyDigestTopic(store, root, app, token, files)) throw digestArchiveConflict('DIGEST_FOLDER_CONFLICT', '汇总目录属于已有同名专题，未写入或移动任何文件');
}

// Classify by title before link validation: an unusable same-day entry is
// evidence, not permission to create another copy.
export function uniqueDigestDocument(files, date) {
  const candidates = files.filter(file => digestTitleDate(file) === date);
  if (candidates.some(file => !documentToken(file.url))) throw digestArchiveConflict('DIGEST_DOCUMENT_LINK_INVALID', '当天的汇总文档缺少可核对的飞书链接，未重复创建');
  const urls = [...new Set(candidates.map(file => file.url))];
  if (urls.length > 1) throw digestArchiveConflict('DIGEST_DOCUMENT_CONFLICT', '飞书有多份同日汇总，请先核对存储目录');
  return urls[0];
}

// Share the exact current and legacy archive paths with generation preflight.
// Resolve shortcuts once per target without ensuring/creating any folder.
export async function* digestArchiveFolders(list, rootToken, selected, {parallel = false} = {}) {
  const roots = selected ? [] : await list(rootToken);
  const current = new Set(matchingDefaultFolders(roots, TOPIC_FOLDER).map(driveToken));
  const parents = new Set(NESTED_TOPIC_FOLDERS.flatMap(name => matchingFolders(roots, name).map(driveToken)));
  if (selected) { current.add(selected); parents.add(selected); }
  const contents = new Map();
  const batchSize = parallel ? 4 : 1;
  const read = token => {
    if (!contents.has(token)) contents.set(token, list(token));
    return contents.get(token);
  };
  for await (const [parent, entries] of listInBatches([...parents], list, batchSize)) {
    const tokens = matchingDefaultFolders(entries, TOPIC_DIGEST_FOLDER).map(driveToken);
    for await (const [token, files] of listInBatches(tokens, read, batchSize)) {
      yield {token, legacy:!current.has(parent), files};
    }
  }
}

function digestHistoryIdentity(url) {
  if (typeof url !== 'string' || !documentToken(url)) return;
  const {origin, pathname} = new URL(url);
  // Ignore query/fragment and trailing-slash variants, but never synthesize a
  // replacement link or conflate different tenant hosts or document kinds.
  return origin + pathname.replace(/\/$/, '');
}

export function mergeDigestHistory(archive, stored) {
  const byDate = new Map(), datesByDocument = new Map(), rejected = new Set();
  for (const {date, url, priority} of [...archive, ...stored]) {
    const identity = digestHistoryIdentity(url);
    if (!identity) { rejected.add(date); continue; }
    const documents = byDate.get(date) ?? new Map();
    const prior = documents.get(identity);
    if (!prior || priority < prior.priority || priority === prior.priority && url < prior.url) {
      documents.set(identity, {date, url, priority});
    }
    byDate.set(date, documents);
    if (!datesByDocument.has(identity)) datesByDocument.set(identity, new Set());
    datesByDocument.get(identity).add(date);
  }
  for (const [date, documents] of byDate) if (documents.size > 1) rejected.add(date);
  for (const dates of datesByDocument.values()) if (dates.size > 1) for (const date of dates) rejected.add(date);
  const items = [...byDate].filter(([date]) => !rejected.has(date))
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([, documents]) => {
      const [{date, url}] = documents.values();
      return {date, url};
    });
  return {items, hasConflicts:rejected.size > 0};
}
