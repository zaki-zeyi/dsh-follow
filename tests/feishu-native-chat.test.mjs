import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { followFeishuTurn } from '../server/feishu-native-chat.mjs';

function fixture() {
  const bus = new EventEmitter();
  const session = { id: 'workspace-feishu' }, other = { id: 'another' };
  const host = { on(name, listener) { bus.on(name, listener); return () => bus.off(name, listener); } };
  const submitted = [];
  const agent = { session, ctx: host, followup(input) { submitted.push(input.id); } };
  const signal = new AbortController();
  const input = { id: 'verified-feishu' };
  const emit = (type, data, owner = session) => bus.emit('session/event', owner, { type, data });
  const message = (turn, text, interrupted = false) => emit('assistant/message', {
    turn, interrupted, message: { content: [{ type: 'reasoning', text: 'not visible' }, { type: 'text', text }] },
  });
  const claim = (turn, message = input, owner = agent) => bus.emit('agent/inbox/claimed', { agent: owner, message, turn });
  return { start: () => followFeishuTurn(host, agent, input, signal.signal), bus, signal, submitted, input, emit, other, message, claim };
}

test('Feishu gets only the finalized answer to its own admitted input, not adjacent desktop output', async () => {
  const f = fixture();
  const work = f.start();
  f.emit('turn/start', { turn: 1 }); f.emit('user/message', { id: 'desktop' });
  f.message(1, 'Desktop response'); f.emit('turn/end', { turn: 1, reason: { kind: 'completed' } });
  f.emit('turn/start', { turn: 2 }); f.claim(2, f.input, f.other); f.emit('user/message', f.input, f.other);
  f.emit('turn/end', { turn: 2, reason: { kind: 'completed' } });
  f.emit('turn/start', { turn: 3 }); f.claim(3); f.emit('user/message', f.input);
  f.message(2, 'Stale desktop answer'); f.message(3, 'Feishu answer'); f.message(3, 'Interrupted', true);
  f.emit('turn/end', { turn: 3, reason: { kind: 'completed' } });
  assert.equal(await work, 'Feishu answer');
  assert.deepEqual(f.submitted, ['verified-feishu']);
  assert.equal(f.bus.listenerCount('session/event'), 0);
  assert.equal(f.bus.listenerCount('agent/inbox/claimed'), 0);
});

test('failed or aborted shared turns never deliver partial output and do not cancel another turn', async () => {
  const f = fixture();
  const work = f.start();
  f.emit('turn/start', { turn: 1 }); f.claim(1); f.emit('user/message', f.input); f.message(1, 'Partial');
  f.emit('turn/end', { turn: 1, reason: { kind: 'error' } });
  await assert.rejects(work, /did not finish/);
  const cancelled = f.start();
  f.signal.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.equal(f.bus.listenerCount('session/event'), 0);
  assert.equal(f.bus.listenerCount('agent/inbox/claimed'), 0);
});

test('assembly failure settles the claimed Feishu input before transcript admission', async () => {
  const f = fixture();
  const work = f.start();
  f.emit('turn/start', { turn: 1 }); f.claim(1);
  f.emit('turn/end', { turn: 1, reason: { kind: 'error' } });
  await assert.rejects(work, /did not finish/);
  assert.equal(f.bus.listenerCount('session/event'), 0);
  assert.equal(f.bus.listenerCount('agent/inbox/claimed'), 0);
});

test('native chat refuses a blocked claim or a turn that mixed in desktop input', async () => {
  const f = fixture();
  const blocked = f.start();
  f.emit('turn/start', { turn: 1 }); f.claim(1);
  f.emit('turn/end', { turn: 1, reason: { kind: 'blocked' } });
  await assert.rejects(blocked, /did not finish in isolation/);
  const mixed = f.start();
  f.emit('turn/start', { turn: 2 }); f.claim(2); f.emit('user/message', f.input);
  f.emit('user/message', { id: 'desktop-steer' }); f.message(2, 'Mixed reply');
  f.emit('turn/end', { turn: 2, reason: { kind: 'completed' } });
  await assert.rejects(mixed, /did not finish in isolation/);
  assert.equal(f.bus.listenerCount('agent/inbox/claimed'), 0);
});

test('原生私聊上下文溢出时仅传递错误类别，禁止重放输入和泄露原始错误', async () => {
  const f = fixture();
  const result = f.start();
  f.emit('turn/start', { turn: 1 });
  f.claim(1);
  f.emit('user/message', f.input);
  f.emit('compaction/end', { turn: 1, error: '402 insufficient_balance private-detail' });
  f.emit('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'CONTEXT_WINDOW_EXCEEDED' } } });
  await assert.rejects(result, { code: 'CONTEXT_WINDOW_EXCEEDED', executed: false, message: 'Native IM context overflow' });
  assert.deepEqual(f.submitted, [f.input.id]);
});

test('压缩失败时区分尚未执行的输入和已有工具操作，混合输入不转发', async () => {
  const f = fixture();
  const reason = { kind: 'error', error: { code: 'MODEL_SWITCH_COMPACTION_FAILED' } };
  const enter = turn => {
    const work = f.start();
    f.emit('turn/start', { turn });
    f.claim(turn);
    return work;
  };
  const before = enter(1);
  f.emit('turn/end', { turn: 1, reason });
  await assert.rejects(before, { code: 'CONTEXT_WINDOW_EXCEEDED', executed: false });
  const after = enter(2);
  f.emit('user/message', f.input);
  f.emit('tool/call', { turn: 2 });
  f.emit('turn/end', { turn: 2, reason });
  await assert.rejects(after, { code: 'CONTEXT_WINDOW_EXCEEDED', executed: true });
  const mixed = enter(3);
  f.emit('user/message', f.input);
  f.emit('user/message', { id: 'desktop' });
  f.emit('turn/end', { turn: 3, reason });
  await assert.rejects(mixed, /did not finish/);
});

test('原生私聊传出限流类别，丢弃供应商原文并清理监听器',async()=>{
  const f=fixture(),work=f.start();
  f.emit('turn/start',{turn:1}); f.claim(1); f.emit('user/message',f.input);
  f.emit('turn/end',{turn:1,reason:{kind:'error',error:{status:429,message:'private-token'}}});
  await assert.rejects(work,e=>e.turnFailure==='RATE_LIMIT' && !JSON.stringify(e).includes('private'));
  assert.equal(f.bus.listenerCount('session/event'),0);
});
