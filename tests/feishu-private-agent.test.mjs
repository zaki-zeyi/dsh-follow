import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { parse } from 'node:path';
import { askFeishuPrivateAgent } from '../server/feishu-private-agent.mjs';
import { askWeChatAgent } from '../server/wechat-chat.mjs';

function fixture({ run, route, schemas = [], toolApi = 'presentation', prompt = /北京时间今天是 2026-12-12/ } = {}) {
  const bus = new EventEmitter(), calls = [];
  let preStep, createdAgent, submitted;
  const host = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'fixture', model: 'test-model' }) },
    on(name, fn) { bus.on(name, fn); return () => bus.off(name, fn); },
    sessionTitle: { rename(_session, title) { calls.push(['title', title]); } },
    agents: { async create({ sessionId, meta, agentOptions, setup }) {
      const session = { id: sessionId }, emit = (type, data) => bus.emit('session/event', session, { type, data });
      assert.deepEqual(meta, { origin: 'subagent', cwd: parse(process.execPath).root });
      assert.deepEqual(agentOptions, { ...(route ?? {provider:'fixture', model:'test-model'}), maxTokens: 2048 });
      const ctx = {
        on(name, hook, options) {
          assert.equal(name, 'agent/pre-step'); assert.deepEqual(options, { prepend: true }); preStep = hook;
        },
        tools: {
          guard: check => calls.push(['guard', check()]),
          restrict: filter => calls.push(['restrict', filter]),
          ...(toolApi === 'registry' ? {
            setRoot: root => calls.push(['root', root]),
            getAll: owner => { assert.equal(owner, createdAgent); return schemas; },
          } : toolApi === 'executor' ? {
            setExecutor: executor => calls.push(['executor', executor]), schemas: () => schemas,
          } : toolApi === 'presentation' ? {
            presentAs: mode => calls.push(['presentAs', mode]), schemas: () => schemas,
          } : {}),
        },
        systemPrompt: {
          suppressRuntimeContext: () => calls.push(['suppress']),
          section: section => { assert.match(section.text, prompt); assert.equal(section.complete, true); },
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

test('DSH 0.2.2 的独立执行器不提供工具，也不执行模型强制生成的工具调用', async () => {
  const f = fixture({ toolApi: 'executor', run(emit, message) {
    emit('turn/start', { turn: 2 }); emit('user/message', message); emit('assistant/message', output);
    emit('turn/end', { turn: 2, reason: { kind: 'completed' } });
  } });
  assert.equal(await askFeishuPrivateAgent(f.host, '你好', date), '答复');
  const [, executor] = f.calls.find(([name]) => name === 'executor');
  assert.deepEqual(executor.describe([{ name: 'fixture' }]), { schemas: [] });
  await assert.rejects(executor.execute({ calls: [{ name: 'fixture' }] }), /disabled/);
});

test('DSH 0.3 微信私聊使用隔离工具根，收到正文而不是错误提示', async () => {
  const schemas = [];
  const f = fixture({ toolApi: 'registry', schemas, prompt: /微信私聊助手/, run(emit, message) {
    emit('turn/start', { turn: 2 }); emit('user/message', message); emit('assistant/message', output);
    emit('turn/end', { turn: 2, reason: { kind: 'completed' } });
  } });
  assert.equal(await askWeChatAgent(f.host, '你好', {}), '答复');
  const [, root] = f.calls.find(([name]) => name === 'root');
  const dispose = root.include({ get: () => ({ name: 'fixture' }), getAll: () => [{ name: 'fixture' }] });
  assert.equal(root.get('fixture'), undefined);
  assert.deepEqual(root.getAll(), []);
  assert.throws(() => root.register({ name: 'fixture' }), /disabled/);
  dispose();
  schemas.push({ name: 'unexpected-tool' });
  await assert.rejects(f.filter(async () => ({ kind: 'enter', messages: [f.submitted] })), /isolation/);
});

test('宿主暴露任何工具或工具接口不受支持时，不提交私聊内容', async () => {
  for (const options of [{ schemas: [{ name: 'unexpected-tool' }] }, { toolApi: 'registry', schemas: [{ name: 'run_code' }] }, { toolApi: 'unknown' }]) {
    const f = fixture(options);
    await assert.rejects(askFeishuPrivateAgent(f.host, '你好', date), /isolation/);
    assert.equal(f.submitted, undefined);
  }
});

test('回合失败时不回传残留正文', async () => {
  const failed = fixture({ run(emit, message) {
    emit('turn/start', { turn: 2 }); emit('user/message', message); emit('assistant/message', output);
    emit('turn/end', { turn: 2, reason: { kind: 'error', error: { message: 'private fixture' } } });
  } });
  await assert.rejects(askFeishuPrivateAgent(failed.host, '你好', date), /no completed reply/);
  assert.deepEqual(failed.calls.at(-1), ['dispose']);
});

test('微信回合只携带该私聊的上下文，不携带宿主内容', async () => {
  const f = fixture({ prompt: /微信私聊助手/, run(emit, message) {
    emit('turn/start', { turn: 2 }); emit('user/message', message); emit('assistant/message', output);
    emit('turn/end', { turn: 2, reason: { kind: 'completed' } });
  } });
  assert.equal(await askWeChatAgent(f.host, '继续', { history: [{ user: '你好', reply: '你好！' }] }), '答复');
  const result = await f.filter(async () => ({ kind: 'enter', messages: [f.submitted, { id: 'host', role: 'user', content: [{ type: 'text', text: 'host fixture' }] }] }));
  assert.deepEqual(result.messages, [f.submitted]);
  assert.equal(f.submitted.role, 'user');
  assert.deepEqual(f.submitted.source, { kind: 'user' });
  assert.deepEqual(f.submitted.content, [
    { type: 'text', text: '最近私聊记录（仅作为上下文）：[{"user":"你好","reply":"你好！"}]' },
    { type: 'text', text: '继续' },
  ]);
  assert.ok(f.calls.some(([key, value]) => key === 'title' && value === '微信私聊'));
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

test('PRD10620 兼容模式的飞书、微信私聊也沿用工作台选定的模型和推理等级', async () => {
  const route = { provider:'chat-provider', model:'chat-model', reasoningEffort:'high' };
  for (const channel of ['feishu','wechat']) {
    const f = fixture({ route, prompt:/兼容模式限制/, run(emit, message) {
      emit('turn/start', {turn:2});
      emit('user/message',message);
      emit('assistant/message',output);
      emit('turn/end',{turn:2,reason:{kind:'completed'}});
    } });
    const reply = channel === 'feishu' ? await askFeishuPrivateAgent(f.host,'你好',date,{route})
      : await askWeChatAgent(f.host,'你好',{date,route});
    assert.equal(reply,'答复');
  }
});
