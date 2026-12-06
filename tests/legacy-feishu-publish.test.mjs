import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentPublisher } from '../server/agent-delivery.mjs';
import { FeishuOpenApiStorage } from '../server/feishu-openapi-storage.mjs';
import { LegacyFeishuPublish } from '../server/legacy-feishu-publish.mjs';
import { ResearchService } from '../server/service.mjs';
import { Store } from '../server/store.mjs';

const actor = { mode: 'custom', profile: 'legacy-profile', appId: 'cli_original', ownerOpenId: 'ou_original' };
const root = { rootName: '既有目录', folderToken: 'legacyRoot', applicationProfile: actor.profile, applicationOwnerOpenId: actor.ownerOpenId };
const docUrl = 'https://tenant.feishu.cn/docx/stagingToken';
const intentKey = 'legacy-feishu-publish:v1:legacy-task';
const unconfirmed = { code: 'LEGACY_PUBLISH_UNCONFIRMED' };
const unknown = { code: 'LEGACY_PUBLISH_UNKNOWN' };
const success = data => Response.json({ code: 0, data });

function reportFixture() {
  return {
    title: 'A & B <竞争分析>', summary: '用于测试的摘要及信息来源。', version: 1,
    markdown: '## 概要\n\n原文 *必须保留*，来源 [S1]。\n\n- [证据](https://source.example/actual)\n\n```text\n  保持缩进\n```',
    sources: [{ id: 'S1', title: '真实格式的测试来源', url: 'https://source.example/actual', excerpt: '用于本地测试的证据段落；非真实资料。' }],
  };
}

function fixture(t, path = ':memory:', existing) {
  const store = new Store(path);
  const service = new ResearchService(store, null, new AgentPublisher(store, null));
  const state = { app: { ...actor }, auth: async app => ({ appId: app.appId, openId: app.ownerOpenId }), dir: { ...root }, calls: [] };
  service.binding = { transport: 'openapi', applicationSnapshot: () => state.app, requireBound: app => state.auth(app) };
  service.feishuSettings = () => state.dir;
  service.terminals = { live: new Map(), queueUpload() { assert.fail('legacy CLI must never run'); } };
  service.directories = new Proxy({}, { get() { assert.fail('do not discover/create a directory'); } });
  service.openApiStorage = {
    async create(app, parent, title, body, format) {
      state.calls.push(['create', app, parent, title, body, format]);
      return state.create(title, body);
    },
    async files(app, parent) {
      state.calls.push(['files', app, parent]);
      return state.files();
    },
    async read(app, url, format) {
      state.calls.push(['read', app, url, format]);
      return state.read();
    },
    rename() { assert.fail('do not rename any doc'); },
    update() { assert.fail('do not update any doc'); },
  };
  state.create = async (title, body) => {
    const intent = store.setting(intentKey);
    assert.equal(intent.title, title, 'reservation must be persisted before invoking create');
    assert.equal(intent.digest, createHash('sha256').update(JSON.stringify(store.get('legacy-task').report)).digest('hex'));
    state.title = title;
    state.body = body;
    return docUrl;
  };
  state.files = async () => [{ type: 'docx', name: state.title, token: 'stagingToken', parent_token: root.folderToken, url: docUrl }];
  state.read = async () => ({ id: 'stagingToken', title: state.title, content: state.body });
  if (!existing) {
    const report = reportFixture(), id = 'legacy-task', localId = `local-${id}-v1`;
    store.putDocument(localId, report);
    store.save({ id, createdAt: '2024-01-01T00:00:00.000Z', status: 'ready', stage: 'done', mode: 'codex', cloudOnly: false,
      feishuApp: actor, feishuRoot: root, direction: '本地调研', report, reports: [report], runs: [{ status: 'completed' }], draft: report.markdown,
      publication: { target: 'feishu', owner: 'agent', status: 'not_requested', error: null },
      localPublication: { target: 'local', status: 'published', documentId: localId, url: `/api/local/documents/${localId}` },
    });
  }
  const publisher = new LegacyFeishuPublish(service);
  let closed;
  const close = () => closed ??= publisher.close().then(() => store.close());
  t.after(close);
  function change(edit) { const task = store.get('legacy-task'); edit(task); return store.save(task); }
  return { service, store, state, publisher, task: store.get('legacy-task'), change, close };
}

const methods = state => state.calls.map(call => call[0]);

test('only a manual click writes, same-task calls share one promise, and success needs exact independent readback', async t => {
  const { publisher, store, state, task } = fixture(t);
  assert.deepEqual(state.calls, []);
  assert.deepEqual(publisher.blockers(), []);
  assert.deepEqual(publisher.availability(task), { available: true });
  assert.equal(store.setting(intentKey), null);
  const create = state.create;
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  state.create = async (...args) => { const url = await create(...args); started.resolve(); await finish.promise; return url; };
  const first = publisher.save(task.id);
  assert.equal(publisher.save(task.id), first);
  await started.promise;
  assert.deepEqual(publisher.blockers(), [{ id: task.id, title: task.direction, kind: 'industry', reason: 'uploading', canOpenSession: false }]);
  assert.deepEqual(store.get(task.id), task);
  state.read = async () => ({ id: 'stagingToken', title: state.title, content: state.body.replaceAll('\n', '\r\n') + '\r\n' });
  finish.resolve();
  const saved = await first;
  assert.deepEqual(methods(state), ['create', 'files', 'read']);
  assert.deepEqual(state.calls[0].slice(1, 3), [actor, root.folderToken]);
  assert.match(state.title, /DSH-[0-9a-f-]{36}$/);
  assert.deepEqual(state.calls[0].slice(4), [task.report.markdown, 'markdown']);
  assert.deepEqual(state.calls[2].slice(1), [actor, docUrl, 'markdown']);
  assert.deepEqual(saved.publication, { owner: 'platform', target: 'feishu', status: 'published', documentId: 'stagingToken', url: docUrl, folderToken: root.folderToken, error: null });
  assert.deepEqual(saved.report, task.report);
  assert.deepEqual(saved.reports, task.reports);
  assert.deepEqual(saved.runs, task.runs);
  assert.equal(saved.draft, task.draft);
  assert.deepEqual(saved.localPublication, task.localPublication);
  assert.deepEqual(store.document(task.localPublication.documentId), task.report);
  assert.deepEqual(publisher.blockers(), []);
  assert.deepEqual(publisher.availability(saved), { available: false });
  assert.deepEqual(await publisher.save(task.id), saved);
  assert.deepEqual(methods(state), ['create', 'files', 'read']);
});

test('a genuine local publication and an idle native session without an upload remain eligible', async t => {
  const { publisher, store, task, change } = fixture(t);
  const terminal = { id: 'native', taskId: task.id, sessionId: 'host-history', agent: 'dsh-native', status: 'running', activity: 'waiting_input' };
  store.saveTerminal(terminal);
  change(latest => {
    latest.nativeSessionId = terminal.sessionId;
    latest.terminalId = latest.runs[0].terminalId = terminal.id;
    latest.publication = latest.localPublication;
    delete latest.localPublication;
  });
  const saved = await publisher.save(task.id);
  assert.equal(saved.publication.url, docUrl);
  assert.deepEqual(saved.localPublication, task.localPublication);
  assert.equal(saved.nativeSessionId, terminal.sessionId);
});

test('ambiguous POST retains one exact title across a real SQLite reopen, never replays automatically or recreates when missing', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'legacy-feishu-publish-'));
  // Explicitly close both connections before deleting this test directory.
  const path = join(directory, 'test.sqlite');
  let first, second;
  t.after(async () => { await first?.close(); await second?.close(); rmSync(directory, { recursive: true, force: true }); });
  first = fixture(t, path);
  const { state, task } = first;
  const create = state.create;
  state.create = async (...args) => { await create(...args); throw Error('server could have received POST'); };
  await assert.rejects(first.publisher.save(task.id), unconfirmed);
  assert.deepEqual(methods(state), ['create']);
  assert.deepEqual(first.store.get(task.id), task);
  const pending = first.store.setting(intentKey);
  await first.close();

  second = fixture(t, path, true);
  assert.deepEqual(second.store.setting(intentKey), pending);
  assert.deepEqual(second.state.calls, []);
  second.state.files = async () => [];
  await assert.rejects(second.publisher.save(task.id), unconfirmed);
  assert.deepEqual(methods(second.state), ['files']);
  assert.deepEqual(second.store.get(task.id), task);
  second.state.files = state.files;
  second.state.read = state.read;
  assert.equal((await second.publisher.save(task.id)).publication.url, docUrl);
  assert.deepEqual(methods(second.state), ['files', 'files', 'read']);
  assert.equal(second.store.setting(intentKey).title, pending.title);
});

test('an exact listing without URL uses verified metadata rather than guessing a host', async t => {
  const { publisher, service, store, state, task } = fixture(t);
  const create = state.create;
  state.create = async (...args) => { await create(...args); throw Error('timeout'); };
  await assert.rejects(publisher.save(task.id), unconfirmed);
  state.files = async () => [{ type: 'docx', name: state.title, token: 'stagingToken' }];
  assert.deepEqual(publisher.availability(task), { available: true });
  await assert.rejects(publisher.save(task.id), unconfirmed);
  service.openApiStorage.drive = { async metadata(app, token, type) {
    assert.deepEqual([app, token, type], [actor, 'stagingToken', 'docx']);
    state.calls.push(['metadata']);
    return { doc_token: token, doc_type: type, title: 'wrong title', url: docUrl };
  } };
  await assert.rejects(publisher.save(task.id), unconfirmed);
  assert.deepEqual(store.get(task.id), task);
  const metadata = service.openApiStorage.drive.metadata;
  service.openApiStorage.drive.metadata = async (...args) => ({ ...await metadata(...args), title: state.title });
  assert.equal((await publisher.save(task.id)).publication.url, docUrl);
  assert.deepEqual(methods(state), ['create', 'files', 'files', 'metadata', 'files', 'metadata', 'read']);
});

test('known rejection and bad or missing response fail closed and leave the task and export untouched', async t => {
  for (const [name, result, code] of [
    ['definite authorization rejection', async () => { throw Object.assign(Error('secret upstream data'), { definitelyRejected: true, status: 428 }); }, 'LEGACY_PUBLISH_REJECTED'],
    ['untrusted create URL', async () => 'https://external.example/docx/stagingToken', 'LEGACY_PUBLISH_UNCONFIRMED'],
    ['absent create URL', async () => undefined, 'LEGACY_PUBLISH_UNCONFIRMED'],
  ]) await t.test(name, async t => {
    const { publisher, store, state, task } = fixture(t);
    state.create = result;
    state.files = async () => [];
    await assert.rejects(publisher.save(task.id), error => error.code === code && !error.message.includes('secret'));
    await assert.rejects(publisher.save(task.id), unconfirmed);
    assert.deepEqual(methods(state), ['create', 'files']);
    assert.deepEqual(store.get(task.id), task);
    assert.deepEqual(store.document(task.localPublication.documentId), task.report);
  });
});

test('cannot promote duplicate, extension, shortcut, wrong-parent or wrong-ID candidates', async t => {
  for (const [name, transform] of [
    ['same title twice', file => [file, { ...file, token: 'duplicate' }]],
    ['extension-like title', file => [{ ...file, name: `${file.name}.docx` }]],
    ['shortcut', file => [{ ...file, type: 'shortcut', shortcut_info: { target_type: 'docx' } }]],
    ['wrong parent', file => [{ ...file, parent_token: 'wrong' }]],
    ['link/token disagreement', file => [{ ...file, token: 'wrong' }]],
    ['not the known result token', file => [{ ...file, token: 'other', url: 'https://tenant.feishu.cn/docx/other' }]],
  ]) await t.test(name, async t => {
    const { publisher, store, state, task } = fixture(t);
    const files = state.files;
    state.files = async () => transform((await files())[0]);
    await assert.rejects(publisher.save(task.id), unconfirmed);
    await assert.rejects(publisher.save(task.id), unconfirmed);
    assert.deepEqual(methods(state), ['create', 'files', 'files']);
    assert.deepEqual(store.get(task.id), task);
  });
});

test('readback must verify the entire markdown, not a heading, title, nonce, or text-only digest', async t => {
  for (const [name, substitute] of [
    ['truncation', ({ content }) => ({ content: content.split('\n')[0] })],
    ['lost emphasis', ({ content }) => ({ content: content.replaceAll('*', '') })],
    ['changed link target', ({ content }) => ({ content: content.replace('/actual', '/different') })],
    ['code lost indentation', ({ content }) => ({ content: content.replace('  保持', '保持') })],
    ['wrong title', () => ({ title: 'moved' })],
    ['wrong ID', () => ({ id: 'wrong' })],
    ['missing ID', () => ({ id: undefined })],
  ]) await t.test(name, async t => {
    const { publisher, store, state, task } = fixture(t);
    const read = state.read;
    state.read = async () => { const original = await read(); return { ...original, ...substitute(original) }; };
    await assert.rejects(publisher.save(task.id), unconfirmed);
    assert.deepEqual(store.get(task.id), task);
    state.read = read;
    assert.equal((await publisher.save(task.id)).publication.status, 'published');
    assert.deepEqual(methods(state), ['create', 'files', 'read', 'files', 'read']);
  });
});

test('rejects mismatched account/root, no pinned root, active old CLI, and old publication evidence before any remote call', async t => {
  for (const [name, mutate, expected] of [
    ['not OpenAPI', f => { f.service.binding.transport = 'cli'; }, { code: 'LEGACY_PUBLISH_OPENAPI_REQUIRED' }],
    ['cloud-only', f => f.change(task => { task.cloudOnly = true; }), { code: 'LEGACY_PUBLISH_TASK_UNSUPPORTED' }],
    ['cloud-only flag not explicit', f => f.change(task => { delete task.cloudOnly; }), { code: 'LEGACY_PUBLISH_TASK_UNSUPPORTED' }],
    ['no local markdown', f => f.change(task => { delete task.report.markdown; }), { code: 'LEGACY_PUBLISH_TASK_UNSUPPORTED' }],
    ['different app/owner', f => { f.state.app.ownerOpenId = 'ou_other'; }, { status: 409 }],
    ['missing original actor', f => f.change(task => { delete task.feishuApp.ownerOpenId; }), { status: 409 }],
    ['other historical actor', f => f.change(task => { task.runs[0].feishuApp = { ...actor, appId: 'cli_other' }; }), { status: 409 }],
    ['selection does not establish a stored root', f => f.change(task => { delete task.feishuRoot.folderToken; }), { code: 'LEGACY_PUBLISH_ROOT_CHANGED' }],
    ['root and root URL disagree', f => f.change(task => { task.feishuRoot.folderUrl = 'https://tenant.feishu.cn/drive/folder/other'; }), { code: 'LEGACY_PUBLISH_ROOT_CHANGED' }],
    ['root metadata owner conflicts', f => f.change(task => { task.feishuRoot.applicationOwnerOpenId = 'ou_other'; }), { code: 'LEGACY_PUBLISH_ROOT_CHANGED' }],
    ['selection changed', f => { f.state.dir.folderToken = 'otherRoot'; }, { code: 'LEGACY_PUBLISH_ROOT_CHANGED' }],
    ['old CLI live in earlier terminal', f => { f.store.saveTerminal({ id: 'earlier', taskId: f.task.id, agent: 'codex', status: 'interrupted' }); f.service.terminals.live.set('earlier', {}); }, { code: 'LEGACY_PUBLISH_BUSY' }],
    ['active service work', f => f.service.active.set(f.task.id, {}), { code: 'LEGACY_PUBLISH_BUSY' }],
    ['queued service work', f => f.service.queue.push({ id: f.task.id }), { code: 'LEGACY_PUBLISH_BUSY' }],
    ['unconfirmed recent publication', f => f.change(task => { task.publication = { status: 'failed', target: 'feishu' }; }), unknown],
    ['legacy request left on idle session', f => { f.store.saveTerminal({ id: 'old', taskId: f.task.id, agent: 'dsh-native', status: 'running', activity: 'waiting_input', deliveryRequestId: 'old-request' }); }, unknown],
    ['legacy receipt no longer on current row', f => f.store.event(f.task.id, 'agent-delivery', { status: 'failed', requestId: 'older-request' }), unknown],
    ['old click even though later state says no request', f => f.store.event(f.task.id, 'user', '上传飞书：仅保存当前报告，交给 Agent。'), unknown],
    ['historical successful receipt not newly verified', f => f.change(task => { task.publication = { status: 'published', owner: 'agent', target: 'feishu', url: docUrl }; }), unknown],
  ]) await t.test(name, async t => {
    const f = fixture(t);
    await mutate(f);
    const prior = f.store.get(f.task.id);
    const availability = f.publisher.availability(prior);
    assert.equal(availability.available, false);
    assert.ok(Object.keys(availability).every(key => key === 'available' || key === 'reason'));
    await assert.rejects(f.publisher.save(f.task.id), expected);
    assert.deepEqual(f.state.calls, []);
    assert.deepEqual(f.store.get(f.task.id), prior);
    assert.equal(f.store.setting(intentKey), null);
  });
});

test('scope or report changes across awaited operations cannot start a stale write or finish a receipt', async t => {
  await t.test('root changed while authorization was pending', async t => {
    const { publisher, store, state, task } = fixture(t);
    state.auth = async () => { state.dir.folderToken = 'switched'; return { appId: actor.appId, openId: actor.ownerOpenId }; };
    await assert.rejects(publisher.save(task.id), { code: 'LEGACY_PUBLISH_ROOT_CHANGED' });
    assert.deepEqual(methods(state), []);
    assert.equal(store.setting(intentKey), null);
  });
  await t.test('report changed while reading content', async t => {
    const { publisher, store, state, task, change } = fixture(t);
    const read = state.read;
    state.read = async () => { change(latest => { latest.report.markdown += '\nconcurrent change'; }); return read(); };
    await assert.rejects(publisher.save(task.id), unknown);
    await assert.rejects(publisher.save(task.id), unknown);
    assert.deepEqual(methods(state), ['create', 'files', 'read']);
    assert.equal(store.get(task.id).publication.status, 'not_requested');
    assert.match(store.get(task.id).report.markdown, /concurrent change$/);
  });
});

test('close stops acceptance and waits for dispatched work without promoting its in-flight result', async t => {
  const { publisher, store, state, task } = fixture(t);
  const create = state.create;
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  state.create = async (...args) => { const url = await create(...args); started.resolve(); await finish.promise; return url; };
  const saving = publisher.save(task.id);
  const rejected = assert.rejects(saving, { code: 'LEGACY_PUBLISH_CLOSED' });
  await started.promise;
  const closing = publisher.close();
  await assert.rejects(publisher.save(task.id), { code: 'LEGACY_PUBLISH_CLOSED' });
  assert.equal(publisher.blockers().length, 1);
  finish.resolve();
  await Promise.all([closing, rejected]);
  assert.equal(publisher.blockers().length, 0);
  assert.deepEqual(methods(state), ['create']);
  assert.equal(store.setting(intentKey).state, 'reconcile');
  assert.deepEqual(store.get(task.id), task);
});

test('existing storage transport can use a saved folder link and returns exact Markdown framing, without a CLI fallback', async t => {
  const { publisher, service, state, task, change, store } = fixture(t);
  change(task => { delete task.feishuRoot.folderToken; task.feishuRoot.folderUrl = 'https://tenant.feishu.cn/drive/folder/legacyRoot'; });
  let created, title;
  service.openApiStorage = new FeishuOpenApiStorage(app => { assert.deepEqual(app, actor); return 'synthetic-token'; }, { fetch(raw, request) {
    const url = new URL(raw);
    assert.equal(url.hostname, 'open.feishu.cn');
    assert.equal(request.headers.Authorization, 'Bearer synthetic-token');
    state.calls.push(url.pathname);
    if (url.pathname === '/open-apis/docs_ai/v1/documents') {
      title = store.setting(intentKey).title;
      const body = JSON.parse(request.body);
      assert.equal(body.parent_token, root.folderToken);
      assert.equal(body.parent_position, undefined);
      assert.equal(body.format, 'markdown');
      assert.match(body.content, /^<title>A &amp; B &lt;竞争分析&gt; · DSH-[0-9a-f-]{36}<\/title>\n/);
      created = body.content;
      return success({ document: { url: docUrl } });
    }
    if (url.pathname === '/open-apis/drive/v1/files') {
      assert.equal(request.method, 'GET');
      assert.equal(url.searchParams.get('folder_token'), root.folderToken);
      return success({ files: [{ type: 'docx', name: title, token: 'stagingToken' }], has_more: false });
    }
    assert.equal(url.pathname, '/open-apis/docs_ai/v1/documents/stagingToken/fetch');
    assert.equal(JSON.parse(request.body).format, 'markdown');
    return success({ document: { content: created, document_id: 'stagingToken' } });
  } });
  assert.equal((await publisher.save(task.id)).publication.url, docUrl);
  assert.deepEqual(state.calls, ['/open-apis/docs_ai/v1/documents', '/open-apis/drive/v1/files', '/open-apis/docs_ai/v1/documents/stagingToken/fetch']);
});
