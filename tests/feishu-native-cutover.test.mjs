import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { connectRuntime } from '../plugin/payload.mjs';
import { Store } from '../server/store.mjs';
import { mockHost } from './fixtures/fake-native-host.mjs';

const historicalId = 'f5500f55-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const pendingId = 'f5500f55-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const client = (base, path, method = 'GET') => fetch(`${base}/api/${path}`, { method });

test('native plugin defaults to OpenAPI, preserves drafts and fences stale CLI uploads', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'native-feishu-cutover-'));
  const store = new Store(join(dataDir, 'research.sqlite'));
  const report = { title: '历史验收报告', summary: '合成摘要', markdown: '# 合成旧报告\n\n保留本地正文。', version: 1 };
  const historic = { id: historicalId, createdAt: '2026-11-01T00:00:00.000Z', direction: '历史报告', sources: 'web', status: 'ready', stage: 'done', mode: 'codex',
    cloudOnly: false, nativeSession: false, feishuApp: { mode: 'default' }, feishuRoot: { rootName: '旧根目录' },
    report, reports: [report], draft: '旧中间文本', publication: { target: 'feishu', owner: 'agent', status: 'not_requested' }, runs: [] };
  store.save(historic);
  store.save({ ...historic, id: pendingId, stage: 'agent_delivery',
    publication: { target: 'feishu', owner: 'agent', status: 'publishing', requestId: 'synthetic-old-attempt' } });
  store.close();

  const host = mockHost();
  let runtime;
  t.after(async () => { await runtime?.close(); rmSync(dataDir, { recursive: true, force: true }); });
  runtime = await connectRuntime({ dataDir }, host);
  const health = await (await client(runtime.url, 'health')).json();
  assert.equal(health.feishuTransport, 'openapi');
  assert.equal(health.transport, 'dsh-native');
  assert.equal((await (await client(runtime.url, 'feishu-cli')).json()).status, 'not_required');
  assert.equal((await (await client(runtime.url, 'feishu-binding')).json()).registrationRequired, true);
  const { task: local } = await (await client(runtime.url, `tasks/${historicalId}`)).json();
  assert.equal(local.cloudOnly, false);
  assert.equal(local.report.markdown, report.markdown);
  assert.equal(local.legacyFeishuSave.available, false, 'history without a proven actor must not migrate to a selected account');
  assert.deepEqual(local.reports, []);
  assert.equal(local.draft, '');
  const { task: pending } = await (await client(runtime.url, `tasks/${pendingId}`)).json();
  assert.equal(pending.publication.status, 'failed');
  assert.equal(pending.publication.legacyUncertain, true);
  assert.equal(pending.publication.requestId, 'synthetic-old-attempt');
  assert.equal(pending.report.markdown, report.markdown);
  assert.equal(runtime.service.queue.length, 0);
  assert.equal(host.calls.filter(call => call.kind === 'prompt').length, 0);
  assert.equal((await client(runtime.url, `tasks/${pendingId}/agent-qr`)).status, 404);
  assert.equal((await client(runtime.url, `tasks/${pendingId}/terminal`, 'POST')).status, 409);
  assert.equal((await client(runtime.url, `tasks/${pendingId}/publish`, 'POST')).status, 409);
  const port = Number(new URL(runtime.url).port);
  await assert.rejects(connectRuntime({ dataDir, port, feishuTransport: 'cli' }, host), /其他飞书连接方式/);
  const reused = await connectRuntime({ dataDir, port, feishuTransport: 'openapi' }, host);
  assert.equal(reused.owned, false);
  await reused.close();
});
