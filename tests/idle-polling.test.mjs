import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { NativeSessions } from '../server/native-sessions.mjs';
import { QueuedSaves } from '../server/queued-saves.mjs';
import { mockHost } from './fixtures/fake-native-host.mjs';
import { fixture } from './helpers.mjs';

test('数百个历史会话只建一次索引，空闲零查询，续聊只访问当前会话', async t => {
  const f = fixture(), host = mockHost(), {store} = f;
  const workRoot = resolve(f.dir, 'sessions');
  for (let i = 0; i < 600; i++) {
    const sessionId = 'session-' + i;
    host.sessionCwds.set(sessionId, resolve(workRoot, 'workspace'));
    store.saveTerminal({id:'terminal-' + i, sessionId, taskId:'task-' + i, agent:'dsh-native',
      workspaceId:'workspace-1', activity:'waiting_input', deliveryRequestId:randomUUID(),
      deliveryPath:resolve(f.dir, 'old-' + i), lastTurnReason:'completed', agentHandoff:true});
  }
  t.mock.method(store,'terminalList',()=>assert.fail('must not materialize terminal history'));
  const list = t.mock.method(store, 'nativeSessionIndex'), read = t.mock.method(store, 'terminal');
  const get = t.mock.method(store, 'get'), save = t.mock.method(store, 'saveTerminal');
  t.mock.timers.enable({apis:['setInterval','setTimeout']});
  const sessions = new NativeSessions(store, host, {workRoot});
  try {
    await sessions.reconcileWorkspace();
    assert.equal(list.mock.callCount(), 1);
    assert.equal(save.mock.callCount(), 0);
    read.mock.resetCalls();
    t.mock.timers.tick(60_000);
    sessions.observeDeliveries();
    assert.equal(read.mock.callCount(), 0);
    assert.equal(get.mock.callCount(), 0);
    host.emit('session-42', 'turn/start');
    const waiting = sessions.waitForTurn('terminal-42', new AbortController().signal);
    host.emit('session-42', 'turn/end', {kind:'completed'});
    await waiting;
    assert.equal(list.mock.callCount(), 1);
    assert.deepEqual([...new Set(read.mock.calls.map(c => c.arguments[0]))], ['terminal-42']);
    assert.equal(sessions.pendingDeliveries.size, 0);
    assert.equal(sessions.turnWaiters.size, 0);
    read.mock.resetCalls();
    t.mock.timers.tick(60_000);
    assert.equal(read.mock.callCount(), 0);
  } finally { sessions.close(); t.mock.timers.reset(); await f.close(); }
});

test('重启只恢复未验收的新轮次，回执晚到按间隔退避，成功后不再读写', async t => {
  const f = fixture(), {store} = f;
  const stamp = new Date().toISOString();
  const task = {id:'task', status:'failed', nativeSession:true, cloudOnly:true, createdAt:stamp,
    terminalId:'terminal', runs:[{status:'failed', endedAt:stamp, terminalId:'terminal', sessionId:'session', failedTurnSequence:1}]};
  const meta = {id:task.terminalId, agent:'dsh-native', taskId:task.id, sessionId:'session', turnSequence:2,
    activity:'waiting_input', lastTurnReason:'completed', lastTurnStartedAt:stamp, lastTurnCompletedAt:stamp,
    deliveryRequestId:randomUUID(), deliveryPath:resolve(f.dir, 'receipt.json'), agentHandoff:true};
  store.save(task);
  store.saveTerminal(meta);
  const sessions = new NativeSessions(store, mockHost(), {workRoot:f.dir});
  const read = t.mock.method(store,'terminal'), save = t.mock.method(store,'saveTerminal');
  const deliveries = [];
  sessions.onDelivery = (...args) => deliveries.push(args);
  t.mock.timers.enable({apis:['setTimeout']});
  try {
    sessions.restoreDelivery(task);
    assert.equal(read.mock.callCount(), 1);
    t.mock.timers.tick(200);
    assert.equal(read.mock.callCount(), 2);
    t.mock.timers.tick(399);
    assert.equal(read.mock.callCount(), 2);
    writeFileSync(meta.deliveryPath, JSON.stringify({requestId:meta.deliveryRequestId, status:'published',
      folderToken:'Root123', url:'https://example.feishu.cn/docx/Retry123'}));
    t.mock.timers.tick(1);
    assert.equal(deliveries.length, 1);
    assert.equal(sessions.pendingDeliveries.size, 0);
    t.mock.timers.tick(60_000);
    assert.equal(read.mock.callCount(), 3);
    assert.equal(save.mock.callCount(), 1);
    assert.equal(deliveries.length, 1);
  } finally { sessions.close(); t.mock.timers.reset(); await f.close(); }
});

test('保存队列空闲时每 30 秒兜底，有新任务立即唤醒，按退避到期时间重试', async t => {
  const f = fixture(), {store} = f;
  const queue = new QueuedSaves({store, binding:{}}, {});
  const jobs = t.mock.method(store,'saveJobs');
  const run = t.mock.method(queue,'run', async job => store.putSaveJob({...job, status:'done'}));
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval'], now:Date.now()});
  try {
    queue.start();
    await Promise.resolve();
    t.mock.timers.tick(29_999);
    await Promise.resolve();
    assert.equal(jobs.mock.callCount(), 1);
    t.mock.timers.tick(1);
    await Promise.resolve();
    assert.equal(jobs.mock.callCount(), 2);
    store.save({id:'task', status:'running', queuedSave:{}, createdAt:new Date().toISOString()});
    store.putSaveJob({id:'job', status:'pending', taskId:'task', role:'report', nextAt:Date.now()+4500});
    queue.wake();
    queue.wake();
    await Promise.resolve();
    assert.equal(jobs.mock.callCount(), 3);
    t.mock.timers.tick(4499);
    await Promise.resolve();
    assert.equal(jobs.mock.callCount(), 3);
    assert.equal(run.mock.callCount(), 0);
    t.mock.timers.tick(1);
    await Promise.resolve();
    assert.equal(run.mock.callCount(), 1);
    await queue.close();
    t.mock.timers.tick(60_000);
    await Promise.resolve();
    assert.equal(jobs.mock.callCount(), 4);
  } finally { await queue.close(); t.mock.timers.reset(); await f.close(); }
});
