import { defaultFolderName, folderVariants } from './default-folders.mjs';
import { englishPrompt } from './report-language.mjs';
import { dailyRoster, dailyState } from './topic-daily-state.mjs';
import { cardTask } from './native-progress.mjs';
import { createHash } from 'node:crypto';
import { deliverFeishu } from './feishu-delivery.mjs';
import { documentToken, escapeXml, plainXml } from './queued-save-documents.mjs';
import { assertDigestArchive, digestArchiveFolders, digestTitleDate, isDigestDate, mergeDigestHistory, ownsLegacyDigestTopic, uniqueDigestDocument } from './topic-digest-archive.mjs';
export { digestFileDate } from './topic-digest-archive.mjs';
import { SYNC_TTL_MS } from './sync-once.mjs';
import { ServiceError } from './service-error.mjs';
import { reportCitationLabel } from './report-format.mjs';
import { digestPromptForRequirements } from './topic-digest-prompt.mjs';
export { defaultDigestPrompt } from './topic-digest-prompt.mjs';
import { z } from 'zod';
import { TOPIC_DIGEST_FOLDER, TOPIC_FOLDER, topicScheduleDate, topicScope } from './topics.mjs';

const titleFor = date => `${TOPIC_DIGEST_FOLDER} · ${date}`;
const notificationTitle = (date, task) => task?.reportLanguage === 'en' ? 'Daily topic digest · ' + date : titleFor(date);
const delay = 15_000;
const startIssues = {
  DIGEST_BINDING_CHANGED:'日报与当前飞书账号不匹配，请恢复生成日报时的飞书绑定。',
  FOLDER_LIST_INCOMPLETE:'飞书目录未读取完整，请检查连接后重试。',
  DIGEST_FOLDER_CONFLICT:'汇总目录与已有同名专题冲突，请先核对飞书目录。',
  DIGEST_DOCUMENT_CONFLICT:'汇总目录存在多份同日文档，请先核对飞书目录。',
  DIGEST_DOCUMENT_LINK_INVALID:'当天的汇总缺少可核对的飞书链接，请先核对飞书目录。',
};
function digestStartIssue(error) {
  if (Object.hasOwn(startIssues, error?.code)) return startIssues[error.code];
  return error instanceof ServiceError && error.status === 428
    ? '请检查飞书绑定和文档访问权限。' : '会话启动前的检查未通过，请稍后重试。';
}
const output = z.object({ report: z.string().trim().min(1).max(6000) }).strict();
const reportLines = (report = '') => report.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
const sourceList = tasks => tasks.map(task => ({ title: task.topic.question, url: task.publication.url }));
const canonical = value => value.replace(/\s+/g, ' ').trim();
const textHash = value => createHash('sha256').update(canonical(value)).digest('hex');
const sourceIdentity = url => {
  if (!documentToken(url)) return;
  const {origin, pathname} = new URL(url);
  return origin + pathname.replace(/\/$/, '');
};
function anchorTargets(content) {
  const targets = [];
  const markup = content.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g, '');
  for (const [, attrs] of markup.matchAll(/<a(?=\s|\/?>)((?:"[^"]*"|'[^']*'|[^'"<>])*)>/g)) {
    for (const [, name, double, single] of attrs.matchAll(/(?:^|\s)([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      if (name !== 'href') continue;
      const href = (double ?? single).replace(/&(?:#(\d+)|#x([\da-fA-F]+)|amp|lt|gt|quot|apos);/g, (entity, decimal, hex) => {
        if (!decimal && !hex) return plainXml(entity);
        const code = decimal ? Number(decimal) : Number.parseInt(hex, 16);
        return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
      });
      targets.push(href);
    }
  }
  return targets;
}
function hasSourceLinks(content, links) {
  // Ignore tracking parameters on the original report links, while retaining
  // the document type and tenant identity.
  const found = new Set(anchorTargets(content).map(sourceIdentity).filter(Boolean));
  return links.every(link => found.has(sourceIdentity(link)));
}

function linkedBlockHash(text, targets) {
  return textHash(JSON.stringify([canonical(text), targets.map(url => new URL(url).href)]));
}

function linkedReadbackHashes(texts) {
  return Object.fromEntries(texts.flatMap(text => {
    const targets = [];
    // Feishu renders [label](URL) as an anchor with visible text [label].
    const rendered = text.replace(/\[([^\[\]\n]+)\]\((https?:\/\/[^\s<>)]+)\)/g, (link, label, url) => {
      if (!URL.canParse(url)) return link;
      targets.push(url);
      return '[' + label + ']';
    });
    return targets.length ? [[textHash(text), linkedBlockHash(rendered, targets)]] : [];
  }));
}

function missingReadbackBlocks(content, expected, linked = {}) {
  const blocks = [...content.matchAll(/<(h[1-6]|p)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/g)].map(match => match[2]);
  const present = new Set(blocks.map(block => textHash(plainXml(block))));
  const rendered = new Set();
  if (Object.keys(linked).length) for (const block of blocks) {
    const urls = anchorTargets(block);
    if (urls.length && urls.every(url => URL.canParse(url))) rendered.add(linkedBlockHash(plainXml(block), urls));
  }
  return expected.filter(hash => !present.has(hash) && !rendered.has(linked[hash]));
}
const deliveryFor = (task, language = task.reportLanguage) => ({
  ...(language === 'en' && { reportLanguage:'en' }),
  notificationRecipient:task.notificationRecipient ?? task.feishuApp?.ownerOpenId,
  notificationApp:task.notificationApp ?? task.feishuApp });

function summaryLines(markdown, english) {
  const lines = markdown.split(/\r?\n/);
  const heading = /^(#{1,6})\s+/;
  const summary = /^(#{1,6})\s+(?:日报摘要|内容摘要|更新摘要|执行摘要|核心摘要|摘要|(?:daily |executive |update |report )?summary|highlights)(?:[：:]\s*|\s*$)(.*)$/i;
  const start = lines.findIndex(line => summary.test(line));
  const clean = line => line.replace(/<\/?(?:title|p|b|strong|em|br|a|span)(?:\s+[^>]*)?\s*\/?>/gi, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s*(?:[-+*]\s+|\d+[.)]\s+|>\s*)/, '').replace(/\*\*|__/g, '').trim();
  if (start >= 0) {
    const [, level, inline] = summary.exec(lines[start]);
    const text = [inline];
    for (const line of lines.slice(start + 1)) {
      const depth = heading.exec(line)?.[1].length;
      if (depth && depth <= level.length) break;
      if (!depth) text.push(line);
    }
    const excerpts = text.map(clean).filter(Boolean);
    if (excerpts.length) return excerpts;
  }
  // Older or customized reports may not have a dedicated section. Use their
  // opening prose as an attributed excerpt instead of inventing an abstract.
  return [english ? 'Excerpt from the source report' : '原日报未单列摘要，以下为正文摘录：', ...lines.filter(line => !heading.test(line))
    .map(clean).filter(line => line && !/^\||^[-=:]{3,}$/.test(line)).slice(0, 3)];
}

function notificationId(url, app, recipient) {
  const h = createHash('sha256').update(JSON.stringify([documentToken(url), app.appId, recipient])).digest('hex');
  return `${h.slice(0,8)}-${h.slice(8,12)}-5${h.slice(13,16)}-8${h.slice(17,20)}-${h.slice(20,32)}`;
}

export class TopicDigest {
  constructor(service, documents, { now = Date.now } = {}) {
    this.service = service;
    this.store = service.store;
    this.documents = documents;
    this.now = now;
    this.starting = new Set();
  }

  context() {
    const app = this.service.binding.applicationSnapshot(), root = this.service.feishuSettings();
    return { app, root, scope: topicScope(root, app) };
  }

  days(scope) { return this.store.setting('topic-digests:' + scope) ?? {}; }
  save(scope, date, patch) {
    const days = this.days(scope);
    this.store.saveSetting('topic-digests:' + scope, { ...days, [date]: { ...days[date], ...patch } });
  }

  expect(scope, date, triggeringId) {
    const day = this.days(scope)[date];
    if (day?.expected || day?.sent || day?.triggered?.includes(triggeringId)) return;
    this.save(scope, date, { triggered: [...(day?.triggered ?? []), triggeringId] });
  }

  roster(scope, date, day) {
    return dailyRoster(this.service, scope, date, day, this.now());
  }

  latest(scope = this.context().scope) {
    const [date, state] = Object.entries(this.days(scope)).filter(([, day]) => day.url).sort(([a], [b]) => b.localeCompare(a))[0] ?? [];
    return state ? { date, url: state.url } : null;
  }

  // Keep only the last complete listing in memory. Rebuild the visible cards
  // against current receipts, in-progress publications and legacy ownership.
  rememberArchive(scope, {appId, openId}, folders) {
    if (!appId || !openId) return;
    this.archiveSnapshot = {scope, appId, openId, folders, at:this.now()};
  }

  async history(scope, {snapshot = false} = {}) {
    this.assertCurrent(scope);
    const {app, root} = this.context(), {binding, directories} = this.service;
    if (!root.folderToken) throw new ServiceError(409, '请先确认飞书存储位置，再查看历史汇总日报');
    async function requireOwner() {
      const bound = await binding.requireBound(app,{background:true});
      if (!bound.openId || !bound.appId || app?.ownerOpenId && app.ownerOpenId !== bound.openId || app?.appId && app.appId !== bound.appId) {
        throw new ServiceError(428, '请恢复当前飞书账号的授权后再查看历史汇总日报');
      }
      return bound;
    }
    const owner = await requireOwner();
    this.assertCurrent(scope);
    const cached = this.archiveSnapshot;
    if (snapshot && cached?.scope === scope && cached.appId === owner.appId && cached.openId === owner.openId) {
      const age = this.now() - cached.at;
      if (age >= 0 && age < 15 * SYNC_TTL_MS) {
        const history = this.historyCards(scope, root, app, owner, cached.folders);
        return age < SYNC_TTL_MS ? history : {...history, refresh:true};
      }
    }
    const list = async token => {
      this.assertCurrent(scope);
      try { return await directories.list(app, token); }
      catch { throw new ServiceError(502, '未能完整读取飞书汇总归档，请检查目录访问权限后重试'); }
    };
    const folders = [];
    for await (const folder of digestArchiveFolders(list, root.folderToken, root.locations?.topics?.token, {parallel:true})) folders.push(folder);
    this.assertCurrent(scope);
    // The default CLI profile can change user without changing the stored
    // application snapshot. Do not return links if the user changed mid-read.
    const live = await requireOwner();
    this.assertCurrent(scope);
    if (live.openId !== owner.openId || live.appId !== owner.appId) throw new ServiceError(409, '读取期间飞书账号已变化，请重试');

    this.rememberArchive(scope, owner, folders);
    return this.historyCards(scope, root, app, owner, folders);
  }

  historyCards(scope, root, app, owner, folders) {
    const tasks = this.store.list(), days = this.days(scope), archive = [], stored = [];
    for (const {token, legacy, files} of folders) {
      const topic = ownsLegacyDigestTopic(this.store, root, app, token, files, tasks);
      for (const file of files) {
        const date = digestTitleDate(file);
        if (!date || days[date]?.creating && days[date].url !== file.url) continue;
        archive.push({date, url:topic ? null : file.url, priority:legacy ? 1 : 0});
      }
    }
    for (const [date, day] of Object.entries(days)) {
      if (!isDigestDate(date) || !documentToken(day?.url) || day.creating) continue;
      const task = day.taskId && this.store.get(day.taskId);
      const delivery = day.destination ?? (task?.topicDigest?.scope === scope && task.topicDigest.date === date ? task : null);
      // A scope without a recorded user/app does not prove a local receipt
      // belongs to the current CLI user. The live archive can still prove it.
      const recipient = delivery?.notificationRecipient ?? delivery?.feishuApp?.ownerOpenId ?? app?.ownerOpenId;
      const appId = delivery?.notificationApp?.appId ?? delivery?.feishuApp?.appId ?? app?.appId;
      if (recipient === owner.openId && appId === owner.appId) stored.push({date, url:day.url, priority:2});
    }
    return mergeDigestHistory(archive, stored);
  }

  date() { return topicScheduleDate(new Date(this.now())); }

  settings(scope) {
    const requirements = this.store.setting('topic-digest-prompt:' + scope)?.requirements ?? '';
    return { prompt:digestPromptForRequirements(requirements), requirements };
  }

  async setRequirements(scope, requirements, reportLanguage) {
    const context = this.context();
    if (context.scope !== scope || !context.root.folderToken) throw new ServiceError(409, '飞书账号或存储位置已变化，请刷新专题列表后再试');
    await this.service.binding.requireBound(context.app,{background:true});
    this.assertCurrent(scope);
    this.store.saveSetting('topic-digest-prompt:' + scope, {requirements, ...(reportLanguage && {reportLanguage})});
    return this.settings(scope);
  }

  retryable(scope, date = this.date()) {
    const day = this.days(scope)[date];
    const key = scope + ':' + date;
    if (!day || day.sent || day.retryRequested || this.starting.has(key) || this.publishing === key) return false;
    if (day.notification?.review === 'checking' && day.notification.retryAt > this.now()) return false;
    const task = day.taskId && this.store.get(day.taskId);
    if (task && !day.url && !day.intent && !task.queuedSave && this.modelBusy(task)) return false;
    return Boolean(day.notification?.status === 'failed' || day.retryAt || ['failed', 'interrupted'].includes(task?.status));
  }

  retryBatch(scope) {
    this.assertCurrent(scope);
    const date = this.date();
    if (!this.retryable(scope, date)) return null;
    const day = this.days(scope)[date];
    // Retain the user's request until every source is ready. This survives a
    // restart and never claims a second task or replaces a published digest.
    const task = day.taskId && this.store.get(day.taskId);
    const delivery = day.url ? 'notification' : day.intent || task?.queuedSave ? 'archive' : null;
    const ready = day.url || day.intent || this.readyTasks(scope, date, this.roster(scope, date, day));
    this.save(scope, date, { retryRequested:true, retryAt:undefined, modelRetryAt:undefined });
    void this.tick();
    return ready ? delivery ?? 'submitted' : 'waiting';
  }

  canCreate(scope, archived) {
    if (!this.service.nativeSessions || !this.service.queuedSaves || this.closed || this.service.closed) return false;
    const date = this.date(), day = this.days(scope)[date] ?? {}, key = scope + ':' + date;
    const context = this.context();
    if (context.scope !== scope || !context.root.folderToken || archived?.date === date || day.url || day.sent || day.taskId || day.creating ||
        this.starting.has(key) || this.publishing === key) return false;
    return Boolean(this.readyTasks(scope, date, this.roster(scope, date, day)));
  }

  async startManual(scope, reportLanguage) {
    const {scope:current} = this.context();
    if (scope !== current) throw new ServiceError(409, '飞书账号或存储位置已变化，请刷新专题列表后再试');
    const date = this.date(), day = this.days(scope)[date];
    if (day?.url || day?.sent) throw new ServiceError(409, '今天已有汇总日报，不能再次生成');
    if (day?.taskId) {
      const task = this.store.get(day.taskId);
      if (task?.topicDigest?.scope === scope && task.topicDigest.date === date) {
        const same = await this.service.binding.requireBound(task.feishuApp,{background:true});
        this.assertCurrent(scope);
        if (!same.openId || same.openId !== task.notificationRecipient || task.notificationApp?.appId && same.appId !== task.notificationApp.appId) {
          throw new ServiceError(428, '请恢复本次汇总绑定的飞书账号后重试');
        }
        const latest = this.days(scope)[date];
        if (latest?.url || latest?.sent) throw new ServiceError(409, '今天已有汇总日报，不能再次生成');
        const existing = latest?.taskId === task.id && this.store.get(task.id);
        if (!existing || this.date() !== date) throw new ServiceError(409, '汇总任务或日期已变化，请刷新专题列表后再试');
        return { date, status:existing.status, task:existing, existing:true };
      }
    }
    return this.startSession(scope, undefined, null, {reportLanguage});
  }

  async generate(scope, prompt, remote, reportLanguage) {
    if (prompt !== undefined) return this.startSession(scope, prompt, remote, {reportLanguage});
    return this.generateLegacy(scope);
  }

  async generateLegacy(scope) {
    const context = this.context();
    if (context.scope !== scope) throw new ServiceError(409, '飞书账号或存储位置已变化，请刷新专题列表后再试');
    if (!context.root.folderToken) throw new ServiceError(409, '请先确认飞书存储位置，再生成日报汇总');
    await this.service.binding.requireBound(context.app,{background:true});
    if (this.context().scope !== scope) throw new ServiceError(409, '飞书账号或存储位置已变化，请刷新专题列表后再试');
    if (this.closed || this.service.closed) throw new ServiceError(503, '工作台正在停止，请稍后再试');

    const date = topicScheduleDate(new Date(this.now()));
    const day = this.days(scope)[date] ?? {};
    if (day.sent) {
      if (!day.manual) this.save(scope, date, { manual: true });
      return { date, status: 'sent' };
    }
    const expected = this.roster(scope, date, day);
    if (!expected.length) throw new ServiceError(409, '今天没有待汇总的专题日报');
    if (!this.readyTasks(scope, date, expected)) throw new ServiceError(409, '今天的专题日报尚未全部生成，请等日报补齐后再试');
    this.save(scope, date, { manual: true, retryAt: undefined });
    // The automatic worker owns all writes. A click wakes that same worker
    // and can retry delivery, but never schedules a second writer or sender.
    void this.tick();
    return { date, status: 'queued' };
  }

  async startSession(scope, prompt, remote, { date = this.date(), automatic = false, reportLanguage } = {}) {
    const context = this.context(), key = scope + ':' + date;
    if (context.scope !== scope || !context.root.folderToken) throw new ServiceError(409, '飞书账号或存储位置已变化，请刷新专题列表后再试');
    if (!this.service.nativeSessions || !this.service.queuedSaves) throw new ServiceError(409, '请在宿主 DSH 中启动汇总会话');
    const day = this.days(scope)[date] ?? {};
    if (day.url || remote?.date === date) throw new ServiceError(409, '今天已有汇总日报，不能再次生成');
    if (this.starting.has(key) || this.publishing === key || day.creating) throw new ServiceError(409, '今天的汇总正在生成或核对，请稍后再试');
    const expected = this.roster(scope, date, day);
    if (!expected.length) throw new ServiceError(409, '今天没有待汇总的专题日报');
    const tasks = this.readyTasks(scope, date, expected);
    if (!tasks) throw new ServiceError(409, '今天的专题日报尚未全部生成，请等日报补齐后再试');
    this.starting.add(key);
    try {
      const digestOwner = await this.requireSourceOwner(context, tasks);
      const archived = await this.findArchived(context, date);
      if (archived) {
        this.save(scope, date, { url:archived.url, sent:true });
        if (!automatic) throw new ServiceError(409, '今天已有汇总日报，不能再次生成');
        return { date, status:'sent' };
      }
      const latest = this.days(scope)[date] ?? {};
      if (latest.url || latest.creating || this.publishing === key) throw new ServiceError(409, '今天已有汇总或正在核对，请刷新后再试');
      if (topicScope(this.service.feishuSettings(), context.app) !== scope || !automatic && this.date() !== date) throw new ServiceError(409, '汇总日期或存储位置已变化，请重新打开汇总');
      const live = this.readyTasks(scope, date, this.roster(scope, date, latest));
      if (!live || JSON.stringify(sourceList(live)) !== JSON.stringify(sourceList(tasks))) throw new ServiceError(409, '当天日报已变化，请重新打开汇总');
      const prior = latest.taskId && this.store.get(latest.taskId);
      let task;
      if (prior) {
        if (!['failed', 'interrupted'].includes(prior.status) || this.service.active.has(prior.id)) throw new ServiceError(409, '汇总会话正在处理，请稍后再试');
        // Never replace a draft already committed for publication.
        if (!prior.queuedSave && prompt !== undefined) {
          this.prepareResearchRetry(prior);
          prior.prompt = prompt;
          delete prior.topicDigest.readable;
          delete prior.topicDigest.numberedHeadings;
          delete prior.topicDigest.layoutVersion;
          this.store.save(prior);
        }
        task = this.service.retry(prior.id, 'research',{retrySource:'digest'});
        this.save(scope, date, { modelRetries:0, modelRetryAt:undefined });
      } else {
        const settings = this.settings(scope);
        // One-off prompts from the legacy endpoint keep the free-form layout.
        const layout = prompt == null ? { readable:true, numberedHeadings:true, layoutVersion:2 } : {};
        const preference = this.store.setting('topic-digest-prompt:' + scope)?.reportLanguage;
        const language = reportLanguage ?? preference ?? (tasks.every(t => t.reportLanguage === 'en') ? 'en' : 'zh');
        const defaultPrompt = language === 'en' ? englishPrompt({topicDigest:settings}) : settings.prompt;
        task = await this.service.createAuthorized({ direction: '专题日报汇总 · ' + date, prompt:prompt ?? defaultPrompt }, undefined,
          { digestOwner, reportLanguage:language, topicDigest: { scope, date, automatic, sources:sourceList(tasks),
            ...(language === 'en' && {reportLanguage:language}), ...layout } });
      }
      return { date, status:'queued', task };
    } catch (error) {
      const latest = this.days(scope)[date];
      if (error.dispatchReason!=='backoff' && this.context().scope === scope && !latest?.taskId && !latest?.url) {
        this.save(scope, date, { startIssue:digestStartIssue(error), retryAt:this.now() + delay });
        this.store.runtimeLog('topic.digest.retry', { phase:'session_start', code:error.code ?? 'DIGEST_SESSION_FAILED' }, 'warn');
      }
      throw error;
    } finally { this.starting.delete(key); }
  }

  async findArchived({app,root,scope}, date) {
    const list = token => this.service.directories.list(app, token);
    const candidates = [], legacyUrls = new Set();
    for await (const {token, legacy, files} of digestArchiveFolders(list, root.folderToken, root.locations?.topics?.token)) {
      const sameDay = files.filter(file => digestTitleDate(file) === date);
      // A coincidentally named old topic is not the new archive. If it contains
      // a same-day candidate, fail closed rather than guessing or duplicating it.
      if (!legacy || sameDay.length) assertDigestArchive(this.store, root, app, token, files);
      candidates.push(...sameDay);
      if (legacy) for (const file of sameDay) legacyUrls.add(file.url);
    }
    this.assertCurrent(scope);
    const url = uniqueDigestDocument(candidates, date);
    return url && { url, legacy:legacyUrls.has(url) };
  }

  nativeTurnActive(terminalId) {
    const meta = terminalId && this.store.terminal(terminalId);
    return meta?.agent === 'dsh-native' && meta.activity === 'working';
  }

  modelBusy(task) {
    return this.service.active.has(task.id) || this.nativeTurnActive(task.terminalId);
  }

  assertNativeIdle(terminalId) {
    if (this.nativeTurnActive(terminalId)) throw new ServiceError(409, '汇总会话正在处理，请等待本轮结束后重试');
  }

  prepareResearchRetry(task) {
    this.assertTask(task);
    if (!['failed', 'interrupted'].includes(task.status)) return;
    this.assertNativeIdle(task.terminalId);
    const {scope,date} = task.topicDigest, day = this.days(scope)[date];
    if (day.intent || day.creating) throw new ServiceError(409, '汇总文档正在核对，不会重新发送 Prompt');
    const tasks = this.readyTasks(scope, date, this.roster(scope, date, day));
    if (!tasks) throw new ServiceError(409, '当天日报尚未全部完成，请等日报补齐后再重试');
    task.topicDigest.sources = sourceList(tasks);
  }

  assertSources(task) {
    const {scope,date,sources} = task.topicDigest;
    const day = this.days(scope)[date] ?? {};
    const reports = this.readyTasks(scope, date, this.roster(scope, date, day));
    if (!reports || JSON.stringify(sourceList(reports)) !== JSON.stringify(sources)) {
      throw new ServiceError(409, '当天日报已变化，等待全部日报完成后再重试');
    }
  }

  claim(task) {
    const {scope,date} = task.topicDigest;
    this.assertCurrent(scope);
    const day = this.days(scope)[date];
    if ((!task.topicDigest.automatic && this.date() !== date) || day?.taskId || day?.url || day?.creating) throw new ServiceError(409, '当天已有汇总或日期已变化，请重新打开汇总');
    this.assertSources(task);
    this.save(scope, date, { taskId:task.id, modelRetries:0, manual:true, startIssue:undefined, retryAt:undefined, retryRequested:undefined });
  }

  async checkTaskOwner(task) {
    const bound = await this.service.binding.requireBound(task.feishuApp,{background:true});
    this.assertTask(task);
    return Boolean(bound.openId && bound.openId === task.notificationRecipient &&
      (!task.notificationApp?.appId || bound.appId === task.notificationApp.appId));
  }

  assertTask(task) {
    const {scope,date} = task.topicDigest;
    this.assertCurrent(scope);
    const day = this.days(scope)[date];
    if (day?.taskId !== task.id || day.url) throw new ServiceError(409, '当前汇总已交付或会话不再有效');
  }

  validateSubmission(input, task) {
    const payload = output.parse(input);
    if (task?.topicDigest?.readable && reportLines(payload.report).length !== task.topicDigest.sources.length + 1) {
      throw new ServiceError(400, '汇总正文第一行请写总体摘要，随后按日报顺序为每个专题各写一行要点。');
    }
    return payload;
  }

  archivedTaskId(scope, digest) {
    const day = digest && this.days(scope)[digest.date];
    return day?.url === digest?.url && day?.taskId && this.store.get(day.taskId)?.publication.url === digest.url ? day.taskId : null;
  }

  manualStatus(scope) {
    const date = this.date(), day = this.days(scope)[date];
    if (this.starting.has(scope + ':' + date) && !day?.taskId && !day?.url) return {date,status:'preparing'};
    if (!day || (!day.taskId && !day.url && !day.intent && !this.roster(scope,date,day).length)) return null;
    const task = day.taskId && cardTask(this.store, this.store.get(day.taskId));
    if (!task && !day.url && !day.intent && day.startIssue && !day.retryRequested) {
      return {date,status:'start_failed',startIssue:day.startIssue};
    }
    const details = task ? {taskId:task.id,prompt:task.prompt,...(!day.retryRequested && task.repairAction && {repairAction:task.repairAction}),...(!day.retryRequested && task.reportRetry && {reportRetry:task.reportRetry})} : {};
    if (day.sent) return {date, ...details, status:'sent'};
    const ready = day.url || day.intent || this.readyTasks(scope, date, this.roster(scope, date, day));
    let status;
    if (day.url) status = day.retryAt || day.notification?.status === 'failed' ? 'notification_failed' : 'notifying';
    else if (!ready && (day.retryRequested || task?.queuedSave)) status = 'waiting';
    else if (day.intent || task?.queuedSave) status = day.retryAt ? 'archive_failed' : 'archiving';
    else if (day.retryRequested || task?.stage === 'dispatch' && task.status === 'running') status = 'retry_queued';
    else status = day.retryAt ? 'retrying' : task && task.status !== 'ready' ? task.status : ready ? 'queued' : 'waiting';
    return {date, ...details, status, ...(status === 'archive_failed' && day.deliveryIssue ? { deliveryIssue:day.deliveryIssue } : {})};
  }

  remoteVisible(scope, digest) {
    if (!digest) return null;
    const local = this.days(scope)[digest.date];
    return local?.creating && local.url !== digest.url ? null : digest;
  }

  readyTasks(scope, date, expected) {
    const plans = this.service.topicSchedules.all();
    const tasks = [];
    for (const id of expected) {
      const { source } = dailyState(this.service, scope, id, date, plans[scope + ':' + id]);
      if (!source) return null;
      tasks.push(source);
    }
    return tasks.length ? tasks : null;
  }

  start() {
    this.timer = setInterval(() => this.tick(), delay);
    this.timer.unref?.();
    this.tick();
  }

  tick() {
    const s = this.service;
    if (this.active || this.closed || s.closed || s.offline?.() || s.binding.completing ||
      s.binding.configuring || s.binding.registration?.busy) return this.active;
    this.active = this.process().catch(() => this.store.runtimeLog('topic.digest.worker_failed', {}, 'error')).finally(() => {
      this.active = null;
    });
    return this.active;
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    await this.active;
  }

  assertCurrent(scope) {
    if (this.closed || this.service.closed) throw new ServiceError(503, '工作台正在停止，请稍后再试');
    if (this.context().scope !== scope) {
      throw Object.assign(new ServiceError(409, '飞书账号或存储位置已变化，汇总暂停'), { code: 'DIGEST_SCOPE_CHANGED' });
    }
  }

  async process() {
    const context = this.context(), { scope, root } = context;
    if (!root.folderToken) return;
    for (const [date, day] of Object.entries(this.days(scope)).sort()) {
      const key = scope + ':' + date;
      if (day.sent) {
        const task = day.taskId && this.store.get(day.taskId);
        if (day.url && task?.status === 'running') this.completeSession(task.id, day.url);
        continue;
      }
      if (day.notification?.status === 'sent') {
        this.service.feishuRecovery?.receipts.remember(day.notification);
        this.save(scope,date,{sent:true,retryAt:undefined});
        continue;
      }
      if (day.notification?.review === 'checking' && day.notification.retryAt > this.now()) continue;
      if (day.url && day.notification?.status === 'failed' && !day.retryRequested && !day.notification.retryAt) continue;
      if (day.notification?.status === 'sending' && Date.parse(day.notification.attemptedAt) + 30_000 > this.now()) continue;
      if (day.retryAt > this.now() || this.starting.has(key)) continue;
      this.assertCurrent(scope);
      const snapshot = day.destination ?? day.intent?.destination;
      const tasks = snapshot && (day.url || day.intent) ? [] : this.readyTasks(scope, date, this.roster(scope, date, day));
      if (!tasks) continue;
      let task = day.taskId && this.store.get(day.taskId);
      if (day.retryRequested) {
        if (task && this.service.active.has(task.id)) continue;
        try {
          if (task && !day.url && ['failed', 'interrupted'].includes(task.status)) {
            await this.requireSourceOwner(context, [...tasks, task]);
            const current = this.store.get(task.id);
            task = ['failed', 'interrupted'].includes(current.status) && (current.queuedSave || !day.intent)
              ? this.service.retry(current.id, 'research',{retrySource:'digest'}) : current;
          }
          this.save(scope, date, { retryRequested:undefined, retryAt:undefined, modelRetries:0, modelRetryAt:undefined });
        } catch (error) {
          this.save(scope, date, { retryAt:this.now() + delay });
          this.store.runtimeLog('topic.digest.retry', { phase:'batch_retry', code:error.code ?? 'DIGEST_SESSION_FAILED' }, 'warn');
          continue;
        }
      }
      const destination = snapshot ?? deliveryFor(tasks[0],task ? task.reportLanguage ?? 'zh' : tasks[0].reportLanguage);
      let url = day.url;
      if (!task && !url && !day.intent && !day.creating && this.service.nativeSessions && this.service.queuedSaves) {
        try { await this.startSession(scope, undefined, null, { date, automatic:true }); }
        catch { /* startSession records preflight errors for the card and worker. */ }
        continue;
      }
      if (task && !url && !day.intent && !task.queuedSave) {
        // Failed research shares the five-minute inspection and per-report
        // budget with other reports. Manual retries above still run immediately.
        continue;
      }
      if (task?.status === 'interrupted' && !url && !day.intent) continue;
      this.publishing = key;
      try {
        const wechatGeneration = task?.wechatGeneration ?? (!task && !day.intent && !day.creating ? this.service.wechatBinding?.generation : undefined);
        const existingUrl = url;
        if (!url && day.intent) {
          url = await this.reconcileCreated(context, date, day.intent, task);
          this.save(scope, date, { url, destination, wechatGeneration, creating:undefined, intent:undefined });
        }
        if (!url) {
          let synthesis;
          if (task) {
            await this.requireSourceOwner(context, [...tasks, task]);
            synthesis = this.validateSubmission(await this.service.queuedSaves.readDraft(task), task).report;
            if (JSON.stringify(task.topicDigest.sources) !== JSON.stringify(sourceList(tasks))) {
              if (!day.creating) {
                delete task.queuedSave;
                task.status = 'failed';
                task.error = '汇总来源已变化，将用最新日报重试';
                task.publication.status = 'pending';
                this.service.save(task);
              }
              throw new ServiceError(409, '汇总来源已变化，请用最新日报重试');
            }
          }
          const published = await this.publish(context, date, day, tasks, synthesis, task?.topicDigest);
          url = published.url;
          if (published.reused) {
            this.save(scope, date, { url, sent:true, reused:true, creating:undefined, expected:undefined, triggered:undefined, attempt:undefined, retryAt:undefined });
            if (task) this.completeSession(task.id, url, true);
            continue;
          }
          this.save(scope, date, { url, destination, wechatGeneration, creating:undefined, intent:undefined });
        }
        if (task && task.status !== 'ready') this.completeSession(task.id, url);
        if (!existingUrl) void this.service.wechatNotifications?.send(wechatGeneration, `digest:${key}`, notificationTitle(date, destination), url,
          () => this.assertCurrent(scope),task).catch(() => {});
        const ok = await this.notify(context, date, url, destination, day);
        if (!this.days(scope)[date]?.notification?.paused)
          this.store.telemetry?.push?.('feishu',ok,notificationId(url,context.app,destination.notificationRecipient ?? destination.feishuApp?.ownerOpenId),task ?? {topicDigest:true});
        if (!ok) continue;
        this.save(scope, date, { url, sent:true, destination:undefined, expected:undefined, triggered:undefined, attempt:undefined, retryAt:undefined, deliveryIssue:undefined });
      } catch (error) {
        const attempt = (day.attempt ?? 0) + 1;
        const deliveryIssue = error.code === 'DIGEST_READBACK_INCOMPLETE' ? '飞书文档已创建，摘要或原文链接未通过读回校验。'
          : error.code === 'DIGEST_CREATE_UNCONFIRMED' ? '上次创建结果尚未确认，正在核对原归档。' : undefined;
        this.save(scope, date, { attempt, deliveryIssue, retryAt: this.now() + Math.min(delay * 2 ** Math.min(attempt - 1, 5), 300_000) });
        this.store.runtimeLog('topic.digest.retry', { phase: url ? 'notification' : 'publication',
          code: error.code ?? 'DIGEST_DELIVERY_FAILED', attempt }, 'warn');
      } finally { this.publishing = null; }
    }
  }

  acceptAgentResult(task) {
    const {scope,date} = task.topicDigest;
    this.assertTask(task);
    this.assertSources(task);
    this.save(scope,date,{url:task.publication.url, destination:deliveryFor(task),
      wechatGeneration:task.wechatGeneration, retryAt:undefined, retryRequested:undefined});
  }

  notifyAgentResult(task) {
    const {scope,date} = task.topicDigest;
    void this.service.wechatNotifications?.send(task.wechatGeneration, 'digest:'+scope+':'+date,
      notificationTitle(date, task), task.publication.url, () => this.assertCurrent(scope),task).catch(() => {});
    void this.tick();
  }

  completeSession(id, url, reused = false) {
    const task = this.store.get(id);
    task.status = 'ready';
    task.stage = 'done';
    task.publication = { ...task.publication, status:'published', url };
    const run = task.runs.at(-1);
    if (run) { run.status = 'completed'; run.endedAt = new Date(this.now()).toISOString(); }
    this.store.transaction(() => {
      this.service.save(task);
      this.service.queuedSaves?.scheduleDraftCleanup(task);
    });
    this.service.event(id, 'system', (reused ? '已存在当天的汇总，未改写或重发：' : '专题日报汇总已保存到飞书：') + url);
  }

  verifyRoster(scope, date, tasks) {
    this.assertCurrent(scope);
    const expected = this.roster(scope, date, this.days(scope)[date]);
    const current = this.readyTasks(scope, date, expected);
    if (!current || current.length !== tasks.length || current.some((task, i) =>
      task.id !== tasks[i].id || task.publication.url !== tasks[i].publication.url)) {
      throw Object.assign(new Error('当天纳入的日报或交付结果已变化'), { code: 'DIGEST_ROSTER_CHANGED' });
    }
    return expected;
  }

  async requireSourceOwner({ app, scope }, tasks) {
    const bound = await this.service.binding.requireBound(app,{background:true});
    this.assertCurrent(scope);
    if (!bound.openId || tasks.some(task => (task.notificationRecipient ?? task.feishuApp?.ownerOpenId) !== bound.openId ||
      task.notificationApp?.appId && task.notificationApp.appId !== bound.appId)) {
      throw Object.assign(new ServiceError(428, '飞书授权与原日报所有者不一致'), { code: 'DIGEST_BINDING_CHANGED' });
    }
    return { openId: bound.openId, appId: bound.appId };
  }

  async publish(context, date, day, tasks, synthesis, { readable, numberedHeadings, layoutVersion, reportLanguage } = {}) {
    const english = reportLanguage === 'en';
    const { app, root, scope } = context, { directories } = this.service;
    await this.requireSourceOwner(context, tasks);
    if (!day.creating) {
      // A queued model task may have started before the upgrade. Check both
      // archives before creating anything in the new one.
      const archived = await this.findArchived(context, date);
      if (archived && (synthesis || archived.legacy)) {
        await this.requireSourceOwner(context, tasks);
        return { url:archived.url, reused:true };
      }
    }
    const ensure = (parent, name) => directories.folder(app, parent, defaultFolderName(name, reportLanguage), undefined, undefined, folderVariants(name));
    const parent = root.locations?.topics?.token ?? await ensure(root.folderToken, TOPIC_FOLDER);
    this.assertCurrent(scope);
    const folder = await ensure(parent, TOPIC_DIGEST_FOLDER);
    this.assertCurrent(scope);
    const files = await this.documents.files(app, folder);
    assertDigestArchive(this.store, root, app, folder, files);
    const title = titleFor(date);
    let url = uniqueDigestDocument(files, date);
    if (url && synthesis && !day.creating) {
      await this.requireSourceOwner(context, tasks);
      return { url, reused:true };
    }
    const synthesisLines = reportLines(synthesis);
    if (!url && day.creating) throw Object.assign(new Error('上次创建尚未确认，继续核对'), { code: 'DIGEST_CREATE_UNCONFIRMED' });
    const sections = [];
    for (const task of tasks) {
      this.assertCurrent(scope);
      const source = task.publication.url;
      const { content } = await this.documents.read(app, source, 'markdown');
      if (!content.trim()) throw new Error('专题日报正文未读回');
      const paragraphs = summaryLines(content, english).join('\n').slice(0, 3000).split('\n').filter(Boolean);
      sections.push({ title: task.topic.question, paragraphs, source });
    }
    const blocks = [], texts = [];
    const add = (tag, text) => {
      blocks.push(`<${tag}>${escapeXml(text)}</${tag}>`);
      texts.push(text);
    };
    const useNumberedHeadings = readable && numberedHeadings;
    const prdLayout = useNumberedHeadings && layoutVersion === 2;
    if (readable) {
      if (useNumberedHeadings) add('h1', english ? 'Summary' : '总摘要');
      else add('h2', english ? 'Summary' : '总体摘要');
      add('p', synthesisLines[0]);
    } else for (const line of synthesisLines) add('p', line);
    for (const [index, {title, paragraphs, source}] of sections.entries()) {
      if (useNumberedHeadings) {
        add('h1', english ? 'Topic ' + (index + 1) + ': ' + title : prdLayout ? `主题${index + 1}: ${title}` : `专题 ${index + 1}：${title}`);
        add('p', synthesisLines[index + 1]);
      } else {
        add('h2', title);
        if (readable) {
          add('p', (english ? 'Takeaway — ' : '一句话要点：') + synthesisLines[index + 1]);
          add('h3', english ? 'Details' : '详细摘要');
        }
      }
      for (const line of paragraphs) add('p', line);
      const label = english ? 'Source report' : prdLayout ? '主题原文链接' : reportCitationLabel(useNumberedHeadings ? '专题原文链接' : '专题日报', date);
      blocks.push(`<p><a href="${escapeXml(source)}">${label}</a></p>`);
    }
    if (!url) {
      const content = blocks.join('');
      await this.requireSourceOwner(context, tasks);
      const expected = this.verifyRoster(scope, date, tasks);
      const intent = { folder, destination:deliveryFor(tasks[0],reportLanguage ?? 'zh'), links:sections.map(section => section.source),
        hashes:texts.map(textHash), linkedHashes:linkedReadbackHashes(texts) };
      this.save(scope, date, { expected, creating:true, intent });
      try { url = await this.documents.create(app, folder, title, content); }
      catch (error) {
        if (error.definitelyRejected) this.save(scope, date, { expected:undefined, creating:undefined, intent:undefined });
        throw error;
      }
      intent.url = url;
      this.save(scope, date, { intent });
      return { url:await this.reconcileCreated(context, date, intent), reused:false };
    }
    this.assertCurrent(scope);
    const { content } = await this.documents.read(app, url);
    if (missingReadbackBlocks(content, texts.map(textHash), linkedReadbackHashes(texts)).length ||
        !hasSourceLinks(content, sections.map(({source}) => source))) {
      throw Object.assign(new Error('汇总日报尚未核对到所有摘要和原文链接'), { code: 'DIGEST_READBACK_INCOMPLETE' });
    }
    await this.requireSourceOwner(context, tasks);
    const expected = this.verifyRoster(scope, date, tasks);
    this.save(scope, date, { expected });
    return { url, reused:false };
  }

  async reconcileCreated(context, date, intent, task) {
    const {app,scope} = context;
    await this.requireSourceOwner(context, [intent.destination]);
    let {url} = intent;
    if (!url) url = uniqueDigestDocument(await this.documents.files(app, intent.folder), date);
    if (!url) throw Object.assign(new Error('上次创建尚未确认，继续核对'), { code:'DIGEST_CREATE_UNCONFIRMED' });
    const {content} = await this.documents.read(app, url);
    let missing = missingReadbackBlocks(content, intent.hashes, intent.linkedHashes);
    if (missing.length && !intent.linkedHashes && task?.queuedSave) {
      // Old intents stored only raw text hashes. Recover equivalent
      // rich-text signatures from the original, integrity-checked draft.
      const lines = reportLines(this.validateSubmission(await this.service.queuedSaves.readDraft(task), task).report);
      const texts = task.topicDigest.readable ? [lines[0], ...lines.slice(1).map(line => '一句话要点：' + line)] : lines;
      missing = missingReadbackBlocks(content, missing, linkedReadbackHashes(texts));
    }
    if (missing.length || !hasSourceLinks(content, intent.links)) {
      throw Object.assign(new Error('汇总日报尚未核对到所有摘要和原文链接'), { code:'DIGEST_READBACK_INCOMPLETE' });
    }
    this.assertCurrent(scope);
    return url;
  }

  async notify({ app, scope }, date, url, task, day) {
    const recipient = task.notificationRecipient ?? task.feishuApp?.ownerOpenId;
    const id = notificationId(url, app, recipient);
    const previous = day.notification?.status === 'sending'
      ? {...day.notification,status:'failed',review:'checking'} : day.notification;
    return deliverFeishu(this.service,{
      id:day.taskId ?? id,topicDigest:true,notificationRecipient:recipient,notificationApp:task.notificationApp ?? task.feishuApp,
    },{
      previous, key:id, links:[url], now:this.now, automatic:!day.retryRequested,
      validate:()=>this.assertCurrent(scope),
      text:()=>task.reportLanguage === 'en' ? notificationTitle(date, task) + ' is ready\n' + url : `${titleFor(date)}已完成\n${url}`,
      save:notification=>this.save(scope,date,{notification,retryAt:notification.retryAt}),
    });
  }
}
