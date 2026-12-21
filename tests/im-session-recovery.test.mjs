import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { createApp } from '../server/app.mjs';
import { contextNotice, createImSessionRecovery, overflowCode } from '../server/im-session-recovery.mjs';

function fixture() {
  const bus = new EventEmitter();
  const state = { pending: false, current: true, unpinned: [], agent: { status: 'idle' },
    record: { id: 'wechat-1', scope: 'private-binding', workspaceId: 'private-workspace', pinnedByWorkbench: true } };
  const store = { setting: () => state.record, saveSetting: (_, value) => { state.record = value; },
    deleteSetting: () => { state.record = undefined; } };
  const host = { agents: { get: () => state.agent }, workspaceRegistry: { unpinSession: id => state.unpinned.push(id) },
    on(name, listener) { bus.on(name, listener); return () => bus.off(name, listener); } };
  const recovery = createImSessionRecovery({ host, store, setting: 'wechat-native-session',
    isSessionId: id => id.startsWith('wechat-'), ownsSession: id => state.current && id === state.record?.id,
    pending: () => state.pending });
  const emit = (type, data, id = 'wechat-1') => bus.emit('session/event', { id }, { type, data });
  return { recovery, state, bus, emit };
}

test('会话满时只记录压缩异常的类别，忽略其他会话，成功后恢复', () => {
  const { recovery, state, bus, emit } = fixture();
  const overflow = { reason: { kind: 'error', error: { code: overflowCode } } };
  emit('turn/start', {});
  emit('compaction/end', { error: '402 insufficient_balance private-data' }, 'wechat-2');
  emit('turn/end', overflow);
  assert.equal(recovery.status().issue, 'overflow');
  emit('turn/start', {});
  emit('compaction/end', { error: '402 insufficient_balance private-data' });
  emit('turn/end', overflow);
  assert.equal(recovery.status().issue, 'summary_balance');
  assert.doesNotMatch(JSON.stringify(state.record), /private-data/);
  assert.doesNotMatch(JSON.stringify(recovery.status()), /private-|wechat-1/);
  assert.match(contextNotice('wechat', { code: overflowCode, summaryBalance: true }), /余额不足.*微信.*新建会话/);
  assert.match(contextNotice('feishu', { code: overflowCode }), /飞书.*新建会话/);
  assert.equal(contextNotice('wechat', { code: 'OTHER' }), undefined);
  emit('turn/end', { reason: { kind: 'completed' } });
  assert.equal(recovery.status().issue, undefined);
  recovery.close();
  assert.equal(bus.listenerCount('session/event'), 0);
});

test('私聊排队、桌面运行、换绑和过期请求都不能切断当前会话', async () => {
  const { recovery, state } = fixture();
  const { revision } = recovery.status();
  const reject = () => assert.throws(() => recovery.reset(revision), { status: 409 });
  state.pending = true;
  reject();
  state.pending = false;
  state.agent.status = 'running';
  reject();
  state.agent = { status: 'idle', inbox: { nextStep: [{}] } };
  reject();
  state.agent = undefined;
  state.current = false;
  reject();
  state.current = true;
  state.record.id = 'wechat-2';
  reject();
  assert.ok(state.record);
  assert.equal(recovery.reset(recovery.status().revision).state, 'empty');
  reject();
  await Promise.resolve();
  assert.deepEqual(state.unpinned, ['wechat-2']);
  recovery.close();
});

test('切换接口只接收本机确认过的当前会话，不能跨频道或重复提交', async t => {
  const { recovery, state } = fixture();
  const cleared = [];
  const app = createApp({ imSessions: { wechat: recovery, clearConfirmation: channel => cleared.push(channel) } });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.close(); recovery.close(); });
  await new Promise(resolve => server.once('listening', resolve));
  const url = 'http://127.0.0.1:' + server.address().port + '/api/im-sessions/';
  const result = await fetch(url + 'wechat');
  assert.equal(result.headers.get('cache-control'), 'no-store');
  const { revision } = await result.json();
  const post = async (channel, data, headers) => (await fetch(url + channel + '/reset', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(data),
  })).status;
  const body = { revision, confirmed: true };
  assert.equal(await post('wechat', body, { Origin: 'https://example.org' }), 403);
  assert.equal(await post('wechat', { revision }), 400);
  assert.equal(await post('feishu', body), 404);
  assert.equal(await post('wechat', body, { 'Content-Type': 'text/plain' }), 415);
  assert.ok(state.record);
  assert.equal(await post('wechat', body), 200);
  assert.equal(await post('wechat', body), 409);
  assert.deepEqual(cleared, ['wechat']);
  assert.equal(state.record, undefined);
});
