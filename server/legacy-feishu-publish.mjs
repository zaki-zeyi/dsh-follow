import { createHash, randomUUID } from 'node:crypto';
import { folderTokenFromUrl } from './feishu-folder.mjs';
import { ServiceError } from './service-error.mjs';

const idPattern = /^[A-Za-z0-9_-]{1,200}$/;
const noncePattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const actorFields = ['mode', 'profile', 'appId', 'ownerOpenId'];
const keyFor = id => `legacy-feishu-publish:v1:${id}`;
const nonempty = value => typeof value === 'string' && Boolean(value.trim());
const hasValue = value => value !== undefined && value !== null && value !== '';
const blocked = (code, message, status = 409) => Object.assign(new ServiceError(status, message), { code });
const unknown = () => blocked('LEGACY_PUBLISH_UNKNOWN', '旧版飞书上传结果无法确认，不会再次创建；本地报告和导出已保留，请核对原会话或原目录。');
const unconfirmed = () => blocked('LEGACY_PUBLISH_UNCONFIRMED', '暂无法确认飞书文档与原报告完全一致；本地报告和导出已保留，再次点击只会核对同一文档。');
const busy = () => blocked('LEGACY_PUBLISH_BUSY', '原任务或旧版终端尚未结束，暂不能保存飞书报告。');

function exactRoot(root, app) {
  if (!root || root.creationUncertain ||
      (hasValue(root.applicationProfile) && root.applicationProfile !== app.profile) ||
      (hasValue(root.applicationOwnerOpenId) && root.applicationOwnerOpenId !== app.ownerOpenId)) return;
  const fromUrl = hasValue(root.folderUrl) ? folderTokenFromUrl(root.folderUrl) : undefined;
  const token = root.folderToken ?? fromUrl;
  if (typeof token !== 'string' || !idPattern.test(token) || (fromUrl !== undefined && fromUrl !== token)) return;
  return token;
}

function docLink(value) {
  if (typeof value !== 'string') return;
  const match = /^https:\/\/((?:[a-z0-9-]+\.)*(?:feishu\.cn|larksuite\.com))\/docx\/([A-Za-z0-9_-]{1,200})\/?(?:[?#][^\s]*)?$/i.exec(value);
  if (!match) return;
  const [, host, token] = match;
  return { token, url: `https://${host.toLowerCase()}/docx/${token}` };
}

function stagingTitle(report, nonce) {
  const label = Array.from(report.title.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim()).slice(0, 55).join('').trim();
  return `${label || '旧报告'} · DSH-${nonce}`;
}

const newlines = text => text.replace(/\r\n/g, '\n');
const escapeTitle = title => title.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char]);
function sameMarkdown(content, body, title) {
  if (typeof content !== 'string') return false;
  const actual = newlines(content), expected = newlines(body);
  // Scope normalization to transport framing and at most one export newline.
  // Never remove whitespace within a line, escapes, URLs, syntax, or blocks.
  const prefix = `<title>${escapeTitle(title)}</title>\n`;
  const candidates = actual.startsWith(prefix) ? [actual, actual.slice(prefix.length)] : [actual];
  return candidates.some(text => text === expected || (text === `${expected}\n` && !expected.endsWith('\n')));
}

function freshPublication(task) {
  const p = task.publication;
  if (!p) return false;
  const localFields = ['target', 'owner', 'status', 'error', 'documentId', 'url', 'writtenBlocks'];
  if (Object.entries(p).some(([field, value]) => !localFields.includes(field) && hasValue(value)) ||
      hasValue(p.error) || (p.writtenBlocks ?? 0) !== 0) return false;
  if (p.target === 'feishu' && p.owner === 'agent' && p.status === 'not_requested') {
    return !hasValue(p.documentId) && !hasValue(p.url);
  }
  // LocalPublisher's synthetic ID/link cannot represent a Feishu receipt.
  const id = `local-${task.id}-v${task.report.version}`;
  return p.target === 'local' && p.status === 'published' && p.owner == null &&
    Number.isSafeInteger(task.report.version) && p.documentId === id && p.url === `/api/local/documents/${id}`;
}

function assertNoOldWork(service, task) {
  const { id } = task;
  if (service.active.has(id) || service.queue.some(job => job.id === id) ||
      task.runs?.some(run => ['queued', 'running'].includes(run.status))) throw busy();
  const referenced = new Set([task.terminalId, ...(task.runs ?? []).map(run => run.terminalId)].filter(Boolean));
  const terminals = service.store.terminalList().filter(meta => meta.taskId === id || referenced.has(meta.id) ||
    (task.nativeSessionId && meta.sessionId === task.nativeSessionId));
  if ([...referenced].some(terminalId => !terminals.some(meta => meta.id === terminalId && meta.taskId === id)) ||
      (task.nativeSessionId && !terminals.some(meta => meta.sessionId === task.nativeSessionId && meta.taskId === id))) throw unknown();
  for (const meta of terminals) {
    // Native host entries remain 'running' while idle between turns. An idle
    // host session is not an active CLI process; the PTY manager's live map is.
    if (service.terminals?.live?.has(meta.id) || meta.status === 'created' ||
        (meta.status === 'running' && (meta.agent !== 'dsh-native' || meta.activity !== 'waiting_input'))) throw busy();
    if (meta.taskId !== id || ['pendingPromptPath', 'deliveryRequestId', 'delivery', 'deliveryKey',
      'uploadPromptSentAt', 'finishedDeliveryKey', 'queuedSavePath'].some(field => hasValue(meta[field]))) throw unknown();
  }
  if (service.store.events(id).some(({ type, data }) =>
    (type === 'agent-delivery' && data?.status !== 'not_requested') ||
    (type === 'state' && data?.stage === 'agent_delivery' && data?.publication !== 'not_requested') ||
    ((type === 'user' || type === 'system') && typeof data === 'string' &&
      (data.startsWith('上传飞书：') || data.startsWith('调研已完成，自动交给原会话 Agent 保存'))))) throw unknown();
}

// Manual compatibility for locally materialized legacy reports only. Constructing
// the publisher never scans tasks or replays writes. Pre-cutover attempts lack
// a durable report/staging identity; never guess by old title, status or date.
export class LegacyFeishuPublish {
  #active = new Map();
  #closed = false;

  constructor(service) { this.service = service; }

  // Presentation-only local admission. Authorization and remote proof still
  // run on an explicit save; do not expose the private reservation to callers.
  availability(task) {
    if (!task?.id || (task.publication?.target === 'feishu' && task.publication?.status === 'published')) return { available: false };
    try {
      if (this.#active.has(task.id)) throw busy();
      const current = this.#context(task.id, this.service.openApiStorage);
      return { available: current.intent?.state !== 'verified' };
    } catch (error) {
      return { available: false, reason: error instanceof ServiceError ? error.message : '暂无法核对旧报告；本地报告和导出已保留。' };
    }
  }

  save(id) {
    if (this.#closed) return Promise.reject(this.#closedError());
    const running = this.#active.get(id);
    if (running) return running.promise;
    const entry = { title: '保存旧报告到飞书' };
    entry.promise = Promise.resolve().then(() => this.#save(id, entry)).finally(() => this.#active.delete(id));
    this.#active.set(id, entry);
    return entry.promise;
  }

  blockers() {
    return [...this.#active].map(([id, { title }]) => ({ id, title, kind: 'industry', reason: 'uploading', canOpenSession: false }));
  }

  async close() {
    this.#closed = true;
    await Promise.allSettled([...this.#active.values()].map(entry => entry.promise));
  }

  #closedError() {
    return blocked('LEGACY_PUBLISH_CLOSED', '飞书保存已停止，本地报告已保留。', 503);
  }

  #context(id, storage) {
    const { service } = this;
    if (this.#closed || service.closed) throw this.#closedError();
    if (service.binding?.transport !== 'openapi' || !storage || storage !== service.openApiStorage ||
        ['create', 'files', 'read'].some(method => typeof storage[method] !== 'function')) {
      throw blocked('LEGACY_PUBLISH_OPENAPI_REQUIRED', '旧报告仅支持通过飞书 OpenAPI 保存，本地报告已保留。', 503);
    }
    const task = service.require(id);
    if (task.cloudOnly !== false || task.remoteOnly || task.queuedSave || task.topic || task.topicDigest || task.analysis ||
        task.industry || task.briefing || task.internal || task.scheduled || task.mode === 'demo' ||
        !nonempty(task.report?.title) || !nonempty(task.report?.markdown) ||
        !task.report.title.isWellFormed() || !task.report.markdown.isWellFormed()) {
      throw blocked('LEGACY_PUBLISH_TASK_UNSUPPORTED', '仅支持保存本地保留正文的普通旧报告。');
    }
    if (['queued', 'running'].includes(task.status)) throw busy();
    assertNoOldWork(service, task);
    const app = task.feishuApp;
    service.assertOpenApiTaskActor(task);
    const parent = exactRoot(task.feishuRoot, app);
    if (!parent || exactRoot(service.feishuSettings(app), app) !== parent) {
      throw blocked('LEGACY_PUBLISH_ROOT_CHANGED', '无法确认原飞书存储目录，请恢复同一个已记录目录；不会查找或创建其他目录。');
    }
    const digest = createHash('sha256').update(JSON.stringify(task.report)).digest('hex');
    const scope = JSON.stringify([...actorFields.map(field => app[field]), parent]);
    const intent = service.store.setting(keyFor(id));
    if (intent !== null && (!noncePattern.test(intent.nonce ?? '') || intent.title !== stagingTitle(task.report, intent.nonce) ||
        intent.digest !== digest || intent.scope !== scope || !['reconcile', 'verified'].includes(intent.state) ||
        (intent.dispatchedToken !== undefined && (typeof intent.dispatchedToken !== 'string' || !idPattern.test(intent.dispatchedToken))))) throw unknown();
    if (intent?.state === 'verified') {
      const link = docLink(intent.url);
      const p = task.publication;
      if (!link || p?.owner !== 'platform' || p.status !== 'published' || p.target !== 'feishu' ||
          p.documentId !== link.token || p.url !== link.url || p.folderToken !== parent) throw unknown();
    } else if (task.status !== 'ready' || !freshPublication(task)) throw unknown();
    return { task, app, parent, digest, scope, intent };
  }

  #same(id, storage, initial) {
    const current = this.#context(id, storage);
    if (current.digest !== initial.digest || current.scope !== initial.scope ||
        JSON.stringify(current.intent) !== JSON.stringify(initial.intent)) throw unknown();
    return current;
  }

  async #save(id, entry) {
    const { service } = this, storage = service.openApiStorage;
    const initial = this.#context(id, storage);
    entry.title = String(initial.task.direction ?? initial.task.report.title).slice(0, 200);
    const bound = await service.requireOpenApiTaskActor(initial.task);
    const current = this.#same(id, storage, initial);
    if (bound?.appId !== current.app.appId || bound?.openId !== current.app.ownerOpenId) throw unknown();
    if (current.intent?.state === 'verified') return current.task;

    let dispatched;
    if (current.intent === null) {
      const nonce = randomUUID();
      current.intent = { state: 'reconcile', nonce, title: stagingTitle(current.task.report, nonce), digest: current.digest, scope: current.scope };
      service.store.transaction(() => {
        this.#same(id, storage, initial);
        service.store.saveSetting(keyFor(id), current.intent);
      });
      try {
        // The only write. A crash after reservation is intentionally indistinguishable
        // from an ambiguous response. Even explicit rejection never clears intent.
        dispatched = docLink(await storage.create(current.app, current.parent, current.intent.title, current.task.report.markdown, 'markdown'));
      } catch (error) {
        if (error?.definitelyRejected === true) {
          throw blocked('LEGACY_PUBLISH_REJECTED', '飞书拒绝了保存请求。本地报告已保留；再次点击只会核对，不会创建第二份。', error.status === 428 ? 428 : 409);
        }
        throw unconfirmed();
      }
      if (!dispatched) throw unconfirmed();
      service.store.transaction(() => {
        this.#same(id, storage, current);
        current.intent = { ...current.intent, dispatchedToken: dispatched.token };
        service.store.saveSetting(keyFor(id), current.intent);
      });
    }

    const { intent, app, parent } = current;
    this.#same(id, storage, current);
    let files;
    try { files = await storage.files(app, parent); }
    catch { throw unconfirmed(); }
    this.#same(id, storage, current);
    if (!Array.isArray(files)) throw unconfirmed();
    // Drive's generic FIND strips extensions and follows shortcuts. A direct,
    // unique, exact-title docx listing in the pinned folder is required here.
    const matches = files.filter(file => file?.name === intent.title);
    const file = matches[0];
    if (matches.length !== 1 || file.type !== 'docx' || typeof file.token !== 'string' || !idPattern.test(file.token) ||
        file.shortcut_info || (file.parent_token !== undefined && file.parent_token !== parent)) throw unconfirmed();
    if (intent.dispatchedToken && intent.dispatchedToken !== file.token) throw unconfirmed();
    let rawUrl = file.url ?? dispatched?.url;
    if (rawUrl === undefined) {
      let metadata;
      try { metadata = await storage.drive?.metadata(app, file.token, 'docx'); }
      catch { throw unconfirmed(); }
      this.#same(id, storage, current);
      if (metadata?.doc_token !== file.token || metadata.doc_type !== 'docx' || metadata.title !== intent.title) throw unconfirmed();
      rawUrl = metadata.url;
    }
    const link = docLink(rawUrl);
    if (!link || link.token !== file.token) throw unconfirmed();
    let read;
    try { read = await storage.read(app, link.url, 'markdown'); }
    catch { throw unconfirmed(); }
    if (read?.id !== link.token || read.title !== intent.title || !sameMarkdown(read.content, current.task.report.markdown, intent.title)) throw unconfirmed();

    return service.store.transaction(() => {
      const { task } = this.#same(id, storage, current);
      if (task.publication.target === 'local') task.localPublication ??= task.publication;
      task.publication = { owner: 'platform', target: 'feishu', status: 'published', documentId: link.token, url: link.url, folderToken: parent, error: null };
      task.stage = 'done';
      service.store.save(task);
      service.store.saveSetting(keyFor(id), { ...intent, state: 'verified', url: link.url });
      return task;
    });
  }
}
