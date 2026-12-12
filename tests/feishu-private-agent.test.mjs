import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { parse } from 'node:path';
import { askFeishuPrivateAgent } from '../server/feishu-private-agent.mjs';

function fixture({ run, schemas = [], modernTools = false } = {}) {
  const bus = new EventEmitter(), calls = [];
  let preStep, createdAgent, submitted;
  const host = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'fixture', model: 'test-model' }) },
    on(name, fn) { bus.on(name, fn); return () => bus.off(name, fn); },
    sessionTitle: { rename(_session, title) { calls.push(['title', title]); } },
    agents: { async create({ sessionId, meta, agentOptions, setup }) {
      const session = { id: sessionId }, emit = (type, data) => bus.emit('session/event', session, { type, data });
      assert.deepEqual(meta, { origin: 'subagent', cwd: parse(process.execPath).root });
      assert.deepEqual(agentOptions, { provider: 'fixture', model: 'test-model', maxTokens: 2048 });
      const ctx = {
        on(name, hook, options) {
          assert.equal(name, 'agent/pre-step'); assert.deepEqual(options, { prepend: true }); preStep = hook;
        },
        tools: {
          guard: check => calls.push(['guard', check()]),
          restrict: filter => calls.push(['restrict', filter]),
          ...(modernTools ? { setExecutor: executor => calls.push(['executor', executor]) }
            : { presentAs: mode => calls.push(['presentAs', mode]) }),
          schemas: () => schemas,
        },
        systemPrompt: {
          suppressRuntimeContext: () => calls.push(['suppress']),
          section: section => { assert.match(section.text, /北京时间今天是 2026-12-12/); assert.equal(section.complete, true); },
        },
      };
      const agent = { ctx, session, followup(message) { submitted = message; calls.push(['follow', message.content[0].text]); run?.(emit, message, bus); } };
      createdAgent = agent;
      setup(ctx, agent);
      return { agent, async dispose() { calls.push(['dispose']); } };
    } },
  };
  return { host, calls, bus, get submitted() { return submitted; }, filter: next => preStep({ agent: createdAgent }, next) };
}
const date = '2026-12-12';
const output = { turn: 2, message: { content: [{ type: 'reasoning', text: 'not sent' }, { type: 'text', text: '答复' }] } };

test('仅返回本条消息当前成功回合已提交的正文，并清理 Agent 和监听器', async () => {
  const f = fixture({ run(emit, message, bus) {
    emit('turn/start', { turn: 2 });
    emit('user/message', message);
    emit('assistant/message', { ...output, turn: 1 });
    emit('assistant/message', output);
    emit('assistant/message', { ...output, interrupted: true, message: { content: [{ type: 'text', text: 'part' }] } });
    bus.emit('session/event', { id: 'different' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'error' } } });
    emit('turn/end', { turn: 2, reason: { kind: 'completed' } });
  } });
  assert.equal(await askFeishuPrivateAgent(f.host, '请帮我改写', date), '答复');
  assert.deepEqual(f.calls, [['guard', 'Tools are disabled for Feishu private replies.'], ['restrict', { allow: [] }],
    ['presentAs', 'native'], ['suppress'], ['title', '飞书私聊'], ['follow', '请帮我改写'], ['dispose']]);
  assert.equal(f.bus.listenerCount('session/event'), 0);
  const local = { id: 'local-instructions', content: [{ type: 'text', text: 'host instruction fixture' }] };
  assert.deepEqual(await f.filter(async () => ({ kind: 'enter', messages: [f.submitted, local] })),
    { kind: 'enter', messages: [f.submitted] });
  assert.deepEqual(await f.filter(async () => ({ kind: 'enter', messages: [local] })), { kind: 'reject' });
  const refusal = { kind: 'reject' };
  assert.equal(await f.filter(async () => refusal), refusal);
});

test('新版 DSH 的独立执行器不提供工具，也不执行模型强制生成的工具调用', async () => {
  const f = fixture({ modernTools: true, run(emit, message) {
    emit('turn/start', { turn: 2 }); emit('user/message', message); emit('assistant/message', output);
    emit('turn/end', { turn: 2, reason: { kind: 'completed' } });
  } });
  assert.equal(await askFeishuPrivateAgent(f.host, '你好', date), '答复');
  const [, executor] = f.calls.find(([name]) => name === 'executor');
  assert.deepEqual(executor.describe([{ name: 'fixture' }]), { schemas: [] });
  await assert.rejects(executor.execute({ calls: [{ name: 'fixture' }] }), /disabled/);
});

test('宿主暴露任何工具时不提交消息，回合失败时不回传残留正文', async () => {
  const unsafe = fixture({ schemas: [{ name: 'unexpected-tool' }] });
  await assert.rejects(askFeishuPrivateAgent(unsafe.host, '你好', date), /isolation/);
  assert.ok(!unsafe.calls.some(([action]) => action === 'follow'));
  assert.deepEqual(unsafe.calls.at(-1), ['dispose']);
  const failed = fixture({ run(emit, message) {
    emit('turn/start', { turn: 2 }); emit('user/message', message); emit('assistant/message', output);
    emit('turn/end', { turn: 2, reason: { kind: 'error', error: { message: 'private fixture' } } });
  } });
  await assert.rejects(askFeishuPrivateAgent(failed.host, '你好', date), /no completed reply/);
  assert.deepEqual(failed.calls.at(-1), ['dispose']);
});

test('模型等待超时或服务关闭时释放 Agent 和监听器', async () => {
  const timed = fixture();
  await assert.rejects(askFeishuPrivateAgent(timed.host, '你好', date, { timeoutMs: 10 }), { name: 'AbortError' });
  assert.equal(timed.bus.listenerCount('session/event'), 0);
  assert.deepEqual(timed.calls.at(-1), ['dispose']);
  const stop = new AbortController(), closing = fixture({ run() { stop.abort(); } });
  await assert.rejects(askFeishuPrivateAgent(closing.host, '你好', date, { signal: stop.signal }), { name: 'AbortError' });
  assert.equal(closing.bus.listenerCount('session/event'), 0);
  assert.deepEqual(closing.calls.at(-1), ['dispose']);
});
