import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync, rmSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { imSessionRetirement } from '../server/im-session-retirement.mjs';
import { answerWithRecovery, contextNotice, watchImTurns, recoveryIssue, overflowCode } from '../server/im-session-recovery.mjs';
import { defineNativeImPreset } from '../server/native-im-preset.mjs';

const failure = code => ({ kind: 'error', error: { code } });
const definition = defineNativeImPreset({ channel: 'feishu' });
const setting = 'feishu-native-session';
function fixture() {
  const bus = new EventEmitter();
  const old = { id: definition.makeSessionId(), workspaceId: 'w', scope: 'binding' };
  const next = { ...old, id: definition.makeSessionId() };
  const settings = new Map([[setting, old]]);
  const store = { setting: key => settings.get(key), saveSetting: (k, v) => settings.set(k, v), transaction: fn => fn() };
  const workspace = { id: 'w', path: '/workspace', sessionIds: [old.id, next.id],
    detachSession(id) { this.sessionIds = this.sessionIds.filter(x => x !== id); } };
  const registry = { get: () => workspace, archivedSessionIds: [],
    archiveSession(id) { this.archivedSessionIds.push(id); },
    unarchiveSession(id) { this.archivedSessionIds = this.archivedSessionIds.filter(x => x !== id); } };
  const agents = new Map();
  const host = { agents, workspaceRegistry: registry, sessionPersistence: {},
    on(name, listener) { bus.on(name, listener); return () => bus.off(name, listener); } };
  const validateHeader = (header, id, cwd) => {
    assert.equal(header.id, id);
    assert.equal(header.agentPreset, definition.id);
    assert.equal(header.cwd, cwd);
  };
  const options = { host, store, setting, definition, nativeSessions: { workspaceState: () => workspace }, validateHeader };
  return { options, bus, old, next, store, agents, workspace, registry };
}

test('只有当前绑定的失败轮次触发恢复，不存储原文，忽略临时压缩错误和其他会话', () => {
  const { options, bus, old, store } = fixture();
  const attempts = [];
  const off = watchImTurns({ ...options, ownsSession: id => id === old.id, isSessionId: definition.isSessionId,
    failed: id => attempts.push(id) });
  const emit = (type, data, id = old.id) => bus.emit('session/event', { id }, { type, data });
  emit('turn/end', { reason: failure(overflowCode) }, 'session-wechat-test');
  emit('turn/end', { reason: failure(overflowCode) }, definition.makeSessionId());
  emit('compaction/end', { error: '402 private details' });
  emit('turn/end', { reason: { kind: 'completed' } });
  emit('turn/start', {});
  emit('turn/end', { reason: failure('NETWORK_ERROR') });
  assert.deepEqual(attempts, []);
  emit('turn/start', {});
  emit('compaction/end', { error: '402 insufficient_balance private' });
  emit('turn/end', { reason: failure(overflowCode) });
  assert.deepEqual(attempts, [old.id]);
  assert.deepEqual(store.setting(setting), { ...old, issue: 'overflow' });
  assert.equal(recoveryIssue(failure('MODEL_SWITCH_COMPACTION_FAILED')), 'compaction');
  assert.equal(recoveryIssue(failure('PI_AI_ERROR'), true), 'compaction');
  assert.equal(recoveryIssue({ kind: 'cancelled' }, true), undefined);
  off();
  assert.equal(bus.listenerCount('session/event'), 0);
});

test('旧会话先移出工作区，宿主释放后只删除该会话的日志，保留新会话和其他文件', async t => {
  const { options, old, next, agents, workspace, registry, store } = fixture();
  const root = mkdtempSync(join(tmpdir(), 'session-cleanup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = id => join(root, 'project', id, 'session.v4.jsonl.zstd');
  for (const record of [old, next]) {
    mkdirSync(join(root, 'project', record.id), { recursive: true });
    writeFileSync(path(record.id), 'chat');
  }
  const keep = join(root, 'project', old.id, 'user-file');
  writeFileSync(keep, 'unrelated');
  const header = { id: old.id, agentPreset: definition.id, cwd: workspace.path };
  let closed = 0, locked = true;
  options.host.sessionPersistence = {
    root, locate: ({ id }) => ({ kind: 'jsonl', path: path(id) }),
    stat: id => ({ header, location: { path: path(id) } }),
    open(id, access) {
      assert.equal(id, old.id);
      assert.equal(access, 'write');
      if (locked) throw new Error('busy');
      return { close() { closed++; } };
    },
  };
  agents.set(old.id, { status: 'running' });
  const first = imSessionRetirement(options);
  first.replace(old, next);
  await first.sweep();
  assert.ok(workspace.sessionIds.includes(old.id));
  agents.set(old.id, { status: 'idle' });
  await first.sweep();
  assert.deepEqual(workspace.sessionIds, [next.id]);
  assert.deepEqual(registry.archivedSessionIds, [old.id]);
  assert.ok(existsSync(path(old.id)));
  agents.clear();
  await first.sweep();
  assert.ok(existsSync(path(old.id)));
  await first.close();
  const second = imSessionRetirement(options);
  locked = false;
  await second.sweep();
  assert.equal(closed, 1);
  assert.equal(existsSync(path(old.id)), false);
  assert.ok(existsSync(path(next.id)) && existsSync(keep));
  assert.deepEqual(registry.archivedSessionIds, []);
  assert.deepEqual(store.setting(setting), next);
  assert.deepEqual(store.setting(setting + '-retired'), []);
  await second.close();
});

test('拒绝清理当前会话、其他频道、工作区或预设的记录', async () => {
  const { options, old, next, store, registry } = fixture();
  const retirement = imSessionRetirement(options);
  options.host.sessionPersistence.stat = id => ({ header: { id, cwd: '/workspace', agentPreset: 'standard' } });
  store.saveSetting(setting + '-retired', [old, next, { ...next, id: 'session-wechat-test' }, { ...next, workspaceId: 'elsewhere' }]);
  await retirement.sweep();
  assert.deepEqual(registry.archivedSessionIds, []);
  assert.equal(store.setting(setting).id, old.id);
  await retirement.close();
});

test('同一条消息最多转交一次，已经操作、换绑或新会话建立失败时不重放', async () => {
  for (const mode of ['fresh', 'again', 'workbench', 'host-tool', 'stale', 'creation-failed', 'network']) {
    let sends = 0, switches = 0;
    const work = answerWithRecovery(async () => {
      if (++sends === 2 && mode === 'fresh') return 'done';
      throw Object.assign(new Error('private'), {
        code: mode === 'network' ? 'NETWORK_ERROR' : overflowCode, executed: mode === 'host-tool',
      });
    }, async () => {
      switches++;
      if (mode === 'creation-failed') throw new Error('unavailable');
    }, () => mode !== 'stale', () => mode === 'workbench');
    if (mode === 'fresh') assert.equal(await work, 'done');
    else await assert.rejects(work, error => {
      const notice = contextNotice('feishu', error);
      if (mode === 'network') assert.equal(notice, undefined);
      if (['host-tool', 'workbench'].includes(mode)) assert.match(notice, /未自动重复/);
      assert.doesNotMatch(notice ?? '', /private|新建会话/);
      return true;
    });
    assert.equal(switches, ['stale', 'network'].includes(mode) ? 0 : 1);
    assert.equal(sends, ['fresh', 'again'].includes(mode) ? 2 : 1);
  }
});
