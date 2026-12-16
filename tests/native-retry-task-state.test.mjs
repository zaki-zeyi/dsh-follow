import { sessionProgress } from '../plugin/payload.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { startRuntime } from '../server/runtime.mjs';
import { briefingTask } from '../server/briefings.mjs';
import { mockHost } from './fixtures/fake-native-host.mjs';
import { until } from './helpers.mjs';

async function failedBriefing() {
  const dir = mkdtempSync(resolve(tmpdir(), 'native-retry-state-')), host = mockHost();
  const runtime = await startRuntime({ port: 0, dataDir: dir, env: { RESEARCH_MODE: 'native' }, host,
    binding: { requireBound: async () => ({ openId: 'ou_fixture', appId: 'cli_fixture' }),
      applicationSnapshot: () => ({ mode: 'default' }), close() {} } });
  host.sessionController.prompt = async request => {
    host.emit(request.sessionId, 'turn/start');
    host.emit(request.sessionId, 'turn/end', { kind: 'error', error: { code: 'MODEL_ERROR' } });
  };
  const task = await runtime.service.createAuthorized(briefingTask({ kind: 'daily', companies: ['后摩智能'], dimensions: ['融资'], sources: ['公司官网'] }));
  await until(() => runtime.service.require(task.id).status === 'failed' && !runtime.service.active.has(task.id));
  const meta = runtime.service.nativeSessions.get(runtime.service.require(task.id).terminalId);
  // Production directory-backed runtimes have no lock owner after failure. This
  // reconciles a finished receipt; it must not require a new remote-write lock.
  runtime.service.directories = {};
  const receipt = { requestId: meta.deliveryRequestId, status: 'published', folderToken: 'Root123', reportFolderToken: 'Daily123',
    url: 'https://example.feishu.cn/docx/NativeRetry123', noUpdates: true, partial: false };
  const write = value => writeFileSync(meta.deliveryPath, JSON.stringify(value));
  return { ...runtime, host, task, meta, receipt, write,
    async close() { await runtime.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('日报失败后原生 DSH 重试 45 分钟交付，同步任务与列表状态且不重复完成', async () => {
  const f = await failedBriefing();
  try {
    let notices = 0; f.service.notifications = { send: async () => { notices++; }, close: async () => {} };
    const events = []; f.service.bus.on(f.task.id, event => events.push(event));
    f.service.cloudWrites.locks.set('old-task-lock', { owner: f.task.id, waiters: [] });
    f.service.cloudWrites.locks.set('unrelated-lock', { owner: 'other-task', waiters: [] });
    const beforeRetry = f.service.require(f.task.id);
    beforeRetry.runs.at(-1).endedAt = new Date(Date.now() - 46 * 60_000).toISOString();
    f.service.store.save(beforeRetry);
    f.host.emit(f.meta.sessionId, 'turn/start');
    const started = f.service.nativeSessions.get(f.meta.id);
    started.lastTurnStartedAt = new Date(Date.now() - 45 * 60_000).toISOString();
    f.service.store.saveTerminal(started);
    assert.equal(started.lastTurnCompletedAt, null);
    assert.equal(started.lastTurnReason, null);
    const progress = () => sessionProgress(f.service.require(f.task.id), f.service.nativeSessions.get(f.meta.id));
    assert.deepEqual(progress(), { retrying: true, status: 'running', runCount: 2 });
    assert.equal(sessionProgress(beforeRetry, { ...started, sessionId: 'old' }).retrying, false);
    assert.equal(sessionProgress(beforeRetry, { ...started, turnSequence: 0 }).retrying, false);
    assert.equal(sessionProgress(beforeRetry, { ...started, lastTurnStartedAt: new Date(Date.now() - 61 * 60000).toISOString() }).retrying, false);
    f.write(f.receipt); f.service.nativeSessions.observeDeliveries();
    assert.equal(f.service.require(f.task.id).status, 'failed', '写好回执但原生轮次未结束不能提前完成');
    f.host.emit(f.meta.sessionId, 'turn/end', { kind: 'completed' });
    await until(()=>f.service.require(f.task.id).status==='ready');
    assert.deepEqual(progress(), { retrying: false, status: 'ready', runCount: 2 });
    const done = f.service.require(f.task.id);
    assert.equal(done.status, 'ready'); assert.equal(done.stage, 'done'); assert.equal(done.error, null);
    assert.equal(done.publication.status, 'published'); assert.equal(done.publication.url, f.receipt.url);
    assert.equal(done.runs.length, 2); assert.equal(done.runs[0].status, 'failed'); assert.equal(done.runs[1].status, 'completed');
    assert.equal(done.runs[1].sessionId, f.meta.sessionId); assert.equal(f.host.created, 1);
    assert.equal(f.service.cloudWrites.locks.has('old-task-lock'), false, '完成后仅释放该任务保留的旧锁');
    assert.equal(f.service.cloudWrites.locks.get('unrelated-lock').owner, 'other-task', '不得释放其它任务的保存锁');
    assert.ok(events.some(event => event.type === 'state' && event.data.status === 'ready' && event.data.stage === 'done'));
    const detail = await (await fetch(f.url + '/api/tasks/' + f.task.id)).json();
    assert.equal(detail.task.status, 'ready'); assert.equal(detail.task.stage, 'done');
    const list = await (await fetch(f.url + '/api/briefings?kind=daily')).json();
    assert.equal(list.items.find(item => item.id === f.task.id).status, 'ready');
    f.service.nativeSessions.observeDeliveries(f.meta.id);
    assert.equal(f.service.require(f.task.id).runs.length, 2); assert.equal(notices, 1);
  } finally { await f.close(); }
});

test('原生重试完成事件先于回执落盘，后续轮询仍同步完成', async () => {
  const f = await failedBriefing();
  try {
    f.host.emit(f.meta.sessionId, 'turn/start');
    f.host.emit(f.meta.sessionId, 'turn/end', { kind: 'completed' });
    assert.equal(f.service.require(f.task.id).status, 'failed');
    f.write(f.receipt); f.service.nativeSessions.observeDeliveries();
    await until(()=>f.service.require(f.task.id).status==='ready');
    assert.equal(f.service.require(f.task.id).status, 'ready');
    assert.equal(f.service.require(f.task.id).stage, 'done');
  } finally { await f.close(); }
});

test('工作台重试仍走新requestId，旧绑定回执不能完成新任务轮次', async () => {
  const f = await failedBriefing();
  try {
    delete f.service.directories;
    f.host.sessionController.prompt = async request => {
      f.host.emit(request.sessionId, 'turn/start');
      const current = f.service.require(f.task.id), meta = f.service.nativeSessions.get(current.terminalId);
      assert.notEqual(meta.id, f.meta.id); assert.notEqual(meta.deliveryRequestId, f.meta.deliveryRequestId);
      assert.equal(meta.sessionId, f.meta.sessionId);
      f.service.recordAgentDelivery(f.task.id, f.meta.id, f.receipt);
      assert.equal(f.service.require(f.task.id).status, 'running');
      writeFileSync(meta.deliveryPath, JSON.stringify({ ...f.receipt, requestId: meta.deliveryRequestId }));
      f.host.emit(request.sessionId, 'turn/end', { kind: 'completed' });
    };
    f.service.retry(f.task.id, 'research');
    await until(() => f.service.require(f.task.id).status === 'ready');
    const done = f.service.require(f.task.id);
    assert.equal(done.runs.length, 2); assert.equal(done.runs[0].status, 'failed');
    assert.equal(done.runs[1].status, 'completed'); assert.equal(f.host.created, 1);
    assert.equal(done.publication.requestId, f.service.nativeSessions.get(done.terminalId).deliveryRequestId);
  } finally { await f.close(); }
});

for (const boundary of ['no-new-turn', 'old-receipt', 'wrong-request', 'wrong-folder', 'missing-folder', 'invalid-briefing', 'cancelled', 'error-turn', 'overdue', 'missing-run', 'run-terminal-mismatch', 'invalid-start']) {
  test(`原生重试状态同步不误恢复：${boundary}`, async () => {
    const f = await failedBriefing();
    try {
      if (boundary === 'no-new-turn') {
        const meta=f.service.nativeSessions.get(f.meta.id);
        meta.lastTurnStartedAt=f.service.require(f.task.id).runs.at(-1).endedAt;
        f.service.store.saveTerminal(meta);
      }
      if (boundary === 'old-receipt') f.write(f.receipt);
      if (boundary !== 'no-new-turn') f.host.emit(f.meta.sessionId, 'turn/start');
      const receipt = { ...f.receipt };
      if (boundary === 'wrong-request') receipt.requestId = '11111111-1111-4111-8111-111111111111';
      if (boundary === 'wrong-folder') {
        const task = f.service.require(f.task.id); task.feishuRoot.folderToken = 'ExpectedRoot'; f.service.store.save(task);
      }
      if (boundary === 'missing-folder') delete receipt.folderToken;
      if (boundary === 'invalid-briefing') receipt.partial = true;
      if (boundary === 'cancelled') { const task = f.service.require(f.task.id); task.status = 'interrupted'; f.service.store.save(task); }
      if (boundary === 'overdue') {
        const task = f.service.require(f.task.id), meta = f.service.nativeSessions.get(f.meta.id);
        task.runs.at(-1).endedAt = new Date(Date.now() - 62 * 60_000).toISOString(); f.service.store.save(task);
        meta.lastTurnStartedAt = new Date(Date.now() - 61 * 60_000).toISOString(); f.service.store.saveTerminal(meta);
      }
      if (boundary === 'missing-run') { const task = f.service.require(f.task.id); task.runs = []; f.service.store.save(task); }
      if (boundary === 'run-terminal-mismatch') { const task = f.service.require(f.task.id); task.runs.at(-1).terminalId = 'old-binding'; f.service.store.save(task); }
      if (boundary === 'invalid-start') { const meta = f.service.nativeSessions.get(f.meta.id); meta.lastTurnStartedAt = 'invalid'; f.service.store.saveTerminal(meta); }
      f.write(receipt);
      f.host.emit(f.meta.sessionId, 'turn/end', { kind: boundary === 'error-turn' ? 'error' : 'completed' });
      f.service.nativeSessions.observeDeliveries();
      assert.equal(f.service.require(f.task.id).status, boundary === 'cancelled' ? 'interrupted' : 'failed');
      assert.equal(f.service.require(f.task.id).runs.length, boundary === 'missing-run' ? 0 : 1);
    } finally { await f.close(); }
  });
}


test('成功回执在旧执行退出前已被消费，退出后的轮询仍恢复完成状态', async () => {
  const f = await failedBriefing();
  try {
    f.service.active.set(f.task.id, new AbortController());
    f.host.emit(f.meta.sessionId, 'turn/start');
    f.write(f.receipt);
    f.host.emit(f.meta.sessionId, 'turn/end', { kind: 'completed' });
    assert.equal(f.service.require(f.task.id).status, 'failed');
    assert.deepEqual(JSON.parse(f.service.nativeSessions.get(f.meta.id).deliveryKey), f.receipt);
    f.service.active.delete(f.task.id);
    f.service.nativeSessions.observeDeliveries();
    await until(()=>f.service.require(f.task.id).status==='ready');
    const done = f.service.require(f.task.id);
    assert.equal(done.status, 'ready');
    assert.equal(done.stage, 'done');
    assert.equal(done.error, null);
    assert.equal(done.runs.length, 2);
    f.service.nativeSessions.observeDeliveries();
    assert.equal(f.service.require(f.task.id).runs.length, 2);
  } finally { f.service.active.delete(f.task.id); await f.close(); }
});


test('Windows BOM 成功回执在原生重试结束后恢复完成，旧 BOM 回执不能误恢复', async () => {
  for (const stale of [false, true]) {
    const f = await failedBriefing();
    try {
      if (stale) writeFileSync(f.meta.deliveryPath, '\uFEFF' + JSON.stringify(f.receipt));
      f.host.emit(f.meta.sessionId, 'turn/start');
      writeFileSync(f.meta.deliveryPath, '\uFEFF' + JSON.stringify(f.receipt));
      f.host.emit(f.meta.sessionId, 'turn/end', { kind: 'completed' });
      f.service.nativeSessions.observeDeliveries();
      if (!stale) await until(()=>f.service.require(f.task.id).status==='ready');
      assert.equal(f.service.require(f.task.id).status, stale ? 'failed' : 'ready');
    } finally { await f.close(); }
  }
});

test('中断后手动继续的任务、日报、会话同步进度，旧回执和普通续聊不算完成', async () => {
  const f = await failedBriefing();
  try {
    const {store,nativeSessions} = f.service;
    const task = store.get(f.task.id);
    task.status = task.runs.at(-1).status = 'interrupted';
    store.save(task);
    const statuses = async () => {
      const get = async path => (await fetch(f.url+'/api/'+path)).json();
      return [(await get('tasks/'+task.id)).task.status,(await get('tasks')).items[0].status,
        (await get('briefings?kind=daily')).items[0].status,
        sessionProgress(store.get(task.id),nativeSessions.get(f.meta.id)).status];
    };
    f.write(f.receipt);
    f.host.emit(f.meta.sessionId,'turn/start');
    assert.deepEqual(await statuses(),Array(4).fill('running'));
    assert.throws(()=>f.service.retry(task.id,'research'),/正在执行/);
    f.host.emit(f.meta.sessionId,'turn/end',{kind:'completed'});
    assert.deepEqual(await statuses(),Array(4).fill('interrupted'));
    f.host.emit(f.meta.sessionId,'turn/start');
    f.write({...f.receipt,url:'https://example.feishu.cn/docx/Updated456'});
    f.host.emit(f.meta.sessionId,'turn/end',{kind:'completed'});
    await until(()=>store.get(task.id).status==='ready');
    assert.deepEqual(await statuses(),Array(4).fill('ready'));
  } finally {await f.close();}
});
