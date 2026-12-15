import { saveError } from './diagnostic-fields.mjs';
import { escapeXml, plainXml } from './queued-save-documents.mjs';
import { normalizedFact, saveDigest } from './queued-save-payload.mjs';
import { ServiceError } from './service-error.mjs';
import { reportCitationLabel } from './report-format.mjs';

const factLine = fact => (fact.conflict ? '【信息冲突】' : '') + fact.text;
const links = (fact, urls) => urls.map(url => {
  const source = fact.sourceLabels?.[url];
  const label = reportCitationLabel(source?.name ?? new URL(url).hostname, source ? source.date : fact.date);
  return ` <a href="${escapeXml(url)}">${escapeXml(label)}</a>`;
}).join('');
const paragraphs = content => [...content.matchAll(/<(p|li)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi)].map(match => match[2]);

// Only remove trailing citations for URLs that will be rendered separately.
// Preserve descriptive link text in the middle of a sentence.
function separateCitations(fact) {
  let text = fact.text.trim();
  const labels = { ...fact.sourceLabels };
  for (;;) {
    const source = fact.sources.find(url => text.endsWith('](' + url + ')'));
    if (!source) break;
    const prefix = text.slice(0, -source.length - 3);
    const start = prefix.lastIndexOf('[');
    if (start < 0 || !prefix.slice(0, start).trim() || prefix.slice(start).includes(']')) break;
    const label = /^(.+)-(\d{4})(\d{2})(\d{2})$/.exec(prefix.slice(start + 1));
    if (!label && !/\s$/.test(prefix.slice(0, start))) break;
    if (label && !labels[source]) labels[source] = { name: label[1], date: label.slice(2).join('-') };
    text = prefix.slice(0, start).trimEnd();
  }
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    (link, label, url) => fact.sources.includes(url) ? label : link);
  return { ...fact, text, sourceLabels: labels };
}

function hasSource(block, url) {
  for (const match of block.matchAll(/<a\b[^>]*?\shref\s*=\s*(["'])(.*?)\1/gi)) {
    if (plainXml(match[2]) === url) return true;
  }
  return false;
}

function supplementalSources(content, date) {
  return paragraphs(content).filter(block => plainXml(block).trimStart().startsWith('补充来源（' + date + '）'));
}

function paragraphFor(content, fact) {
  const expected = normalizedFact(fact.text);
  // Compare within one block so unrelated facts elsewhere in the document do not
  // accidentally satisfy this update. This also recognizes legacy dated entries.
  return paragraphs(content).find(block => {
    const text = plainXml(block);
    return normalizedFact(text).includes(expected) &&
      (text.includes(fact.date) || text.includes(fact.date.replaceAll('-', '/')));
  });
}

function headingFor(content, dimension) {
  for (const heading of content.matchAll(/<h[1-9]\s+([^>]*)>([\s\S]*?)<\/h[1-9]>/gi)) {
    if (normalizedFact(plainXml(heading[2]).replace(/^\s*\d+[.、]\s*/, '')) !== normalizedFact(dimension)) continue;
    const id = /(?:^|\s)(?:id|block-id)="([\w-]+)"/.exec(heading[1])?.[1];
    if (id) return id;
  }
}

export async function mergeQueuedFacts({ documents, store, task, url, facts, check }) {
  const app = task.feishuApp;
  let doc = await documents.read(app, url);
  const key = 'save-facts:' + (doc.id || url);
  const recorded = store.setting(key) ?? {};
  const dimensions = new Map();
  for (const input of facts) {
    const fact = separateCitations(input);
    const entries = dimensions.get(fact.dimension) ?? [];
    entries.push(fact);
    dimensions.set(fact.dimension, entries);
  }
  let added = 0, conflicts = 0;
  for (const [dimension, entries] of dimensions) {
    const anchor = headingFor(doc.content, dimension);
    let needsHeading = !anchor;
    for (const fact of entries) {
      const identity = saveDigest(fact.date + ':' + normalizedFact(fact.key));
      const variant = saveDigest(normalizedFact(fact.text));
      const entry = recorded[identity] ?? { variants: [], sources: [] };
      const matched = paragraphFor(doc.content, fact);
      const alreadySaved = Boolean(matched) || entry.variants.includes(variant) || entry.variants.length > 0 && !fact.conflict;
      let supplements;
      const missingSources = fact.sources.filter(url => {
        if (matched ? hasSource(matched, url) : entry.sources.includes(saveDigest(url))) return false;
        supplements ??= supplementalSources(doc.content, fact.date);
        return !supplements.some(block => hasSource(block, url));
      });
      // A lost response or a stale read is not evidence that the write failed.
      // Check the remote document first, including after a process restart.
      const pending = entry.pending;
      if (pending && ((!pending.supplement && !matched) ||
          (pending.supplement && missingSources.some(url => pending.sources.includes(saveDigest(url)))))) {
        throw saveError(new ServiceError(409, '上次写入的事实或来源尚未读回，已暂停重复写入。请核对飞书文档后仅重试保存。'),'facts_verify','PRIOR_WRITE_PENDING');
      }
      if (!alreadySaved || missingSources.length) {
        const date = '（' + fact.date + '）';
        const text = alreadySaved ? '补充来源' : factLine(fact);
        const sources = alreadySaved ? missingSources : fact.sources;
        const body = task.topic && !alreadySaved
          ? escapeXml(text) + links(fact, sources) + escapeXml(date)
          : escapeXml(text + date) + links(fact, sources);
        const block = '<p>' + body + '</p>';
        const currentAnchor = headingFor(doc.content, dimension);
        if (!Number.isSafeInteger(doc.revision) || doc.revision < 1)
          throw saveError(new ServiceError(503, '飞书未返回可用于更新的文档版本'),'revision_check','MISSING_REVISION');
        check();
        // Persist only fingerprints, never report text or URLs.
        entry.pending = { supplement: alreadySaved, sources: sources.map(saveDigest) };
        recorded[identity] = entry;
        store.saveSetting(key, recorded);
        try {
          await documents.update(app, url, doc.revision, (needsHeading && !currentAnchor ? '<h2>' + escapeXml(dimension) + '</h2>' : '') + block, currentAnchor);
        } catch (error) {
          if (error.definitelyRejected) {
            delete entry.pending;
            store.saveSetting(key, recorded);
          }
          throw error;
        }
        doc = await documents.read(app, url);
        const blocks = alreadySaved ? supplementalSources(doc.content, fact.date) : [paragraphFor(doc.content, fact)];
        if (!sources.every(url => blocks.some(block => block && hasSource(block, url)))) {
          throw saveError(new ServiceError(503, '飞书尚未读回本次事实和来源，平台将重新核对'),'facts_verify','READBACK_PENDING');
        }
        needsHeading = false;
        if (!alreadySaved) { added++; if (fact.conflict) conflicts++; }
      }
      delete entry.pending;
      entry.variants = [...new Set([...entry.variants, variant])];
      entry.sources = [...new Set([...entry.sources, ...fact.sources.map(saveDigest)])];
      recorded[identity] = entry;
      store.saveSetting(key, recorded);
    }
  }
  return { added, conflicts, dimensions: [...dimensions.keys()] };
}
