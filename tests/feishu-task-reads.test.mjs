import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { queuedSavePrompt } from '../server/queued-save-prompt.mjs';
import { startRuntime } from '../server/runtime.mjs';
import { mockHost } from './fixtures/fake-native-host.mjs';
import { createVolatileFeishuCredentials } from '../server/feishu-openapi-grants.mjs';
import { readTaskFeishuDocument } from '../server/feishu-task-reads.mjs';

const app = { mode: 'custom', appId: 'cli_fixture9', ownerOpenId: 'ou_example', profile: 'test-profile' };
const doc = 'https://fixture.feishu.cn/docx/selected';
const other = 'https://fixture.feishu.cn/docx/unselected';
const requestId = 'aaaabbbb-aaaa-4aaa-8aaa-aaaabbbbaaaa';
const terminalId = 'bbbbcccc-bbbb-4bbb-8bbb-bbbbccccbbbb';

function fixture() {
  const task = { id: 'fixture-task', status: 'running', cloudOnly: true, nativeSession: true, terminalId,
    feishuApp: app, analysis: { companies: ['合成甲'] }, analysisSources: { companies: [{ name: '合成甲', url: doc }, { name: '合成乙', url: other }] },
    prompt: '合成资料测试', publication: {}, runs: [] };
  const meta = { id: terminalId, taskId: task.id, agent: 'dsh-native', activity: 'working', deliveryRequestId: requestId, feishuReadPath: '/tmp/read.mjs',
    queuedSaveConfig: '/tmp/config.json', queuedSavePath: '/tmp/save.mjs' };
  const controller = new AbortController();
  return { task, meta, controller, service: {
    require: () => task, store: { terminal: id => id === terminalId ? meta : undefined },
    active: new Map([[task.id, { controller }]]), binding: { transport: 'openapi' }, assertOpenApiTaskActor() {},
  }, input: { requestId, terminalId, url: doc } };
}

test('native reader uses exactly the task snapshot and only approved source URLs', async () => {
  const { service, input, task, meta, controller } = fixture();
  let reads = 0;
  service.openApiStorage = { async read(application, url, format) {
    assert.deepEqual(application, app);
    assert.equal(url, doc);
    assert.equal(format, 'markdown');
    reads++;
    return { content: '# 合成正文' };
  } };
  const read = overrides => readTaskFeishuDocument(service, task.id, { ...input, ...overrides });
  for (const override of [{ url: other }, { url: doc + '?extra=1' }, { requestId: 'wrong' }, { terminalId: 'wrong' }]) {
    await assert.rejects(read(override), { status: 403 });
  }
  assert.deepEqual(await read(), { content: '# 合成正文' });
  const prompt = queuedSavePrompt(task, meta);
  assert.match(prompt, /node "\/tmp\/read\.mjs" "\/tmp\/config\.json"/);
  assert.doesNotMatch(prompt, /lark-cli/);
  controller.abort();
  await assert.rejects(read(), { status: 403 });
  assert.equal(reads, 1);
});

test('ending or replacing the work turn during a read prevents returning content', async () => {
  const { service, input, task, meta } = fixture();
  service.openApiStorage = { async read() { meta.activity = 'waiting_input'; return { content: 'must not be returned' }; } };
  await assert.rejects(readTaskFeishuDocument(service, task.id, input), { status: 403 });
});

test('one isolated runtime uses OpenAPI diagnostics and blocks old writes before dispatch', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'feishu-openapi-cutover-'));
  let runtime;
  try {
    const unreachable = () => assert.fail('no vendor service expected for this test');
    runtime = await startRuntime({ env: { RESEARCH_MODE: 'native', LARK_CLI_COMMAND: '/missing-cli' }, dataDir, port: 0,
      host: mockHost(), openApiFeishu: { credentials: createVolatileFeishuCredentials(), registerApp: unreachable, storageOptions: { fetch: unreachable } } });
    assert.equal(runtime.service.binding.transport, 'openapi');
    assert.equal(runtime.service.nativeSessions.openApiReads, true);
    assert.strictEqual(runtime.service.queuedSaves.documents, runtime.service.openApiStorage);
    const base = runtime.url + '/api/';
    assert.equal((await (await fetch(base + 'feishu-cli')).json()).status, 'not_required');
    assert.equal((await (await fetch(base + 'feishu-monitor/check', { method: 'POST' })).json()).status, 'error');
    const request = (url, method, body) => fetch(base + url, { method,
      ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    assert.equal((await request('document-deletions/company?target=fake&scope=fake', 'GET')).status, 409);
    assert.equal((await request('tasks/nonexistent/publish', 'POST')).status, 404);
    for (const [path, body] of [['write-lock', { requestId }], ['write-operation', { requestId, terminalId, action: 'begin' }]]) {
      const response = await request(`tasks/nonexistent/${path}`, 'POST', body);
      assert.equal(response.status, 409);
    }
  } finally {
    await runtime?.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
