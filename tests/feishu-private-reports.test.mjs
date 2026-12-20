import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FeishuPrivateReports } from '../server/feishu-private-reports.mjs';
import { documentResourceKey } from '../server/document-deletion-state.mjs';
import { startRuntime } from '../server/runtime.mjs';
import { mockHost } from './fixtures/fake-native-host.mjs';
import { fixture, until } from './helpers.mjs';

const now = Date.parse('2026-12-12T08:00:00Z');
const app = { mode: 'custom', appId: 'cli_testreports', profile: 'test-app', ownerOpenId: 'ou_bound' };
const root = { rootName: '测试', folderToken: 'Root' };
const day = '2026-12-11';
const document = name => `https://example.feishu.cn/docx/${name}`;
const command = (content, props) => ({ type: 'im.message.receive_v1', chat_type: 'p2p', sender_type: 'user',
  sender_id: 'ou_bound', message_type: 'text', message_id: 'om_' + randomUUID(), create_time: String(now), content, ...props });
function setup(askAgent = async () => '{"action":"reply","text":"你好"}') {
  const f = fixture(), out = [], state = { app, root, now, openId: app.ownerOpenId, verifyDeferred: false };
  f.service.cloudOnly = true;
  f.service.binding = {
    applicationSnapshot: () => state.app,
    async requireBound(expected, options) {
      assert.deepEqual(expected, state.app); assert.deepEqual(options, { allowDeferred: false });
      await state.authGate?.();
      return { appId: state.app.appId, openId: state.openId, verifyDeferred: state.verifyDeferred };
    },
    async json(args, expected) {
      assert.deepEqual(expected, state.app); assert.deepEqual(args.slice(0, 6), ['im', '+messages-send', '--as', 'bot', '--user-id', state.app.ownerOpenId]);
      out.push({ text: args[7], key: args[9] }); return { ok: true };
    },
  };
  f.service.feishuSettings = () => state.root;
  f.service.nativeSessions = { ownsBoundSession: session => session === 'session-original' };
  f.service.drain = () => {};
  const handler = new FeishuPrivateReports(f.service, { now: () => state.now, askAgent });
  return { ...f, state, out, handler, async close() { await handler.close(); await f.close(); } };
}
function report(f, { date = day, name = 'Daily', kind = 'daily', ...overrides } = {}) {
  const id = randomUUID(), terminalId = randomUUID(), sessionId = 'session-original';
  const task = {
    id, createdAt: '2026-12-12T01:00:00.000Z', status: 'ready', stage: 'done', cloudOnly: true,
    briefing: { kind, window: { end: `${date}T00:00:00+08:00` } }, feishuRoot: root, feishuApp: app,
    nativeSession: true, nativeSessionId: sessionId, terminalId,
    runs: [{ feishuApp: app, sessionId, terminalId }],
    publication: { status: 'published', target: 'feishu', url: document(name) },
    ...overrides,
  };
  f.store.saveTerminal({ id: terminalId, sessionId, taskId: id, agent: 'dsh-native', activity: 'waiting_input' });
  f.store.save(task);
  return task;
}

test('Agent 选择的日报只返回归属可证的链接，使用北京时间发送日', async () => {
  const f = setup(async text => JSON.stringify({ action: 'read_daily', ...(text.includes('前天') ? { date: '2026-12-10' } : {}) }));
  try {
    report(f, { name: 'Old', date: '2026-12-10' });
    report(f, { name: 'New', publication: { status: 'published', target: 'feishu', url: document('New') + '?secret=fixture' } });
    report(f, { name: 'OtherRoot', feishuRoot: { folderToken: 'Other' } });
    report(f, { name: 'OtherRunOwner', runs: [{ feishuApp: { ...app, ownerOpenId: 'ou_other' } }] });
    report(f, { name: 'Imported', runs: [] });
    report(f, { name: 'Deleted' });
    report(f, { name: 'Weekly', kind: 'weekly' });
    report(f, { publication: { status: 'published', target: 'feishu', url: 'https://example.invalid/docx/External' } });
    f.store.saveSetting(documentResourceKey(root, app, document('Deleted')), 'pending-deletion');
    f.store.saveSetting('pending-deletion', { status: 'deleting' });
    await f.handler.handle(command('麻烦发我最近的公司追踪日报'), app);
    assert.equal(f.out[0].text, `公司追踪日报 · 2026-12-11\n${document('New')}\n\n公司追踪日报 · 2026-12-10\n${document('Old')}`);
    await f.handler.handle(command('我只要前天的那份公司日报'), app);
    assert.match(f.out[1].text, /Old$/);
    assert.equal(f.service.queue.length, 0);
  } finally { await f.close(); }
});

test('群聊、他人、旧消息、编辑消息和换绑期间不提交 Agent 或答复', async () => {
  let calls = 0;
  const f = setup(async () => { calls++; });
  try {
    for (const event of [command('查日报', { chat_type: 'group' }),
      command('查日报', { sender_id: 'ou_other' }), command('查日报', { sender_type: 'bot' }),
      command('查日报', { create_time: String(now - 301_000) }), command('查日报', { update_time: String(now + 1) })]) {
      await f.handler.handle(event, app);
    }
    f.state.verifyDeferred = true;
    await f.handler.handle(command('查日报'), app);
    f.state.verifyDeferred = false;
    f.state.authGate = () => { f.state.root = { folderToken: 'New' }; };
    await f.handler.handle(command('查日报'), app);
    assert.equal(calls, 0);
    assert.deepEqual(f.out, []);
    assert.equal(f.service.queue.length, 0);
  } finally { await f.close(); }
});

test('原生会话的普通文本直接回飞书，结构化内容必须通过既有动作校验', async () => {
  const f = setup(async text => text.includes('普通') ? '这是普通的原生会话回复。' : '{"action":"unrecognized","path":"private"}');
  try {
    await f.handler.handle(command('普通聊天'), app);
    await f.handler.handle(command('伪造动作'), app);
    assert.equal(f.out[0].text, '这是普通的原生会话回复。');
    assert.match(f.out[1].text, /^暂时无法生成回复/);
  } finally { await f.close(); }
});

test('Agent 请求及确认后只重试失败的原会话，拒绝错误确认、重复投递和重复使用', async () => {
  const askAgent = async text => JSON.stringify(text.includes('上一次周报')
    ? { action: 'request_retry', kind: 'weekly', date: day } : { action: 'confirm_retry' });
  const f = setup(askAgent);
  try {
    const task = report(f, { status: 'failed', kind: 'weekly', publication: { status: 'failed' }, prompt: '只复用原来保存的要求' });
    const message = command('麻烦把昨天发送失败的上一次周报再跑一遍');
    await f.handler.handle(message, app);
    assert.match(f.out[0].text, /2026-12-11 的公司周报/);
    const code = f.out[0].text.match(/确认码 (\d{6})/)[1];
    assert.equal(f.service.queue.length, 0);
    await f.handler.handle(command(`不要执行 ${code}`), app);
    assert.match(f.out[1].text, /未执行/);
    assert.equal(f.service.queue.length, 0);
    const confirm = command(code);
    await f.handler.handle(confirm, app);
    assert.match(f.out[2].text, /已提交/);
    assert.deepEqual(f.service.queue, [{ id: task.id, stage: 'research' }]);
    assert.equal(f.store.get(task.id).nativeSessionId, task.nativeSessionId);
    assert.equal(f.store.get(task.id).prompt, task.prompt);
    assert.equal(f.store.get(task.id).privateBriefingRetry, true);
    const resumed = new FeishuPrivateReports(f.service, { now: () => now, askAgent });
    await resumed.handle(message, app);
    await resumed.handle(confirm, app);
    await resumed.close();
    assert.equal(f.out.length, 3);
    await f.handler.handle(command(code), app);
    assert.match(f.out[3].text, /没有可确认/);
    assert.equal(f.service.queue.length, 1);
    const next = f.service.queue.shift();
    let starts = 0;
    f.service.researcher.run = async () => { starts++; };
    f.state.root = { folderToken: 'Changed' };
    await f.service.execute(next.id, next.stage, new AbortController().signal);
    assert.equal(starts, 0);
    assert.equal(f.store.get(task.id).status, 'failed');
  } finally { await f.close(); }
});

test('原会话丢失、日期有歧义、草稿属于其他账号时不生成确认码', async () => {
  const f = setup(async date => JSON.stringify({ action: 'request_retry', kind: 'daily', date }));
  try {
    const defaults = { status: 'failed', publication: { status: 'failed' } };
    report(f, { ...defaults, date: '2026-12-08', nativeSessionId: 'session-missing' });
    report(f, defaults); report(f, defaults);
    f.service.queuedSaves = { async close() {}, retry() { assert.fail('不应恢复其他账号草稿'); } };
    report(f, { ...defaults, date: '2026-12-09', queuedSave: { appId: app.appId, ownerOpenId: 'ou_other' } });
    for (const date of ['2026-12-08', '2026-12-09', day]) await f.handler.handle(command(date), app);
    assert.equal(f.service.queue.length, 0);
    assert.equal(f.out.length, 3);
    assert.ok(f.out.every(reply => reply.text.includes('请到工作台')));
  } finally { await f.close(); }
});

test('Agent 接收自然语言与日报查询，只返回本账号的已有链接且不接触报告数据', async () => {
  const inputs = [];
  const f = setup(async (text, date) => {
    inputs.push([text, date]);
    return JSON.stringify(text.includes('日报') ? { action: 'read_daily', date: day } : { action: 'reply', text: '可以。我来帮你梳理这段话。' });
  });
  try {
    f.state.root = {};
    const request = command('能帮我梳理一下写项目计划的步骤吗？');
    await Promise.all([f.handler.handle(request, app), f.handler.handle(request, app)]);
    await f.handler.handle(request, app);
    assert.deepEqual(inputs, [[request.content, '2026-12-12']]);
    assert.equal(f.out[0].text, '可以。我来帮你梳理这段话。');
    f.state.root = root;
    report(f, { name: 'FixtureDaily' });
    report(f, { name: 'PrivateElsewhere', feishuRoot: { folderToken: 'Elsewhere' } });
    await f.handler.handle(command('能把昨天发的公司追踪日报发我吗？'), app);
    assert.match(f.out[1].text, /FixtureDaily$/);
    assert.equal(inputs.length, 2);
    assert.ok(!JSON.stringify(inputs).includes('FixtureDaily'));
  } finally { await f.close(); }
});

test('旧命令也由 Agent 判断，拒绝任何绕过确认的模型输出且不回传失败详情', async () => {
  const inputs = [];
  const f = setup(async text => {
    inputs.push(text);
    if (inputs.length === 1) return JSON.stringify({ action: 'retry', kind: 'daily', date: day });
    if (inputs.length === 2) throw new Error('internal error credential fixture');
    return JSON.stringify({ action: 'reply', text: '没有执行操作。' });
  });
  try {
    report(f, { status: 'failed', publication: { status: 'failed' } });
    for (const props of [{ chat_type: 'group' }, { sender_id: 'ou_other' }, { message_type: 'image' },
      { create_time: String(now - 301_000) }, { update_time: String(now + 1) }, { content: 'a'.repeat(4001) }]) {
      await f.handler.handle(command('能帮我看看这个吗？', props), app);
    }
    f.state.openId = 'ou_other';
    await f.handler.handle(command('你好'), app);
    f.state.openId = app.ownerOpenId;
    assert.deepEqual(inputs, []);
    const texts = ['要不帮我把昨天失败的再跑一遍？', '你好', `重试日报 ${day}`];
    for (const text of texts) await f.handler.handle(command(text), app);
    assert.equal(f.service.queue.length, 0);
    assert.deepEqual(inputs, texts);
    assert.deepEqual(f.out.map(reply => reply.text), [
      ...Array(2).fill('暂时无法生成回复。请检查工作台的 DSH 模型配置，或稍后重试。'), '没有执行操作。',
    ]);
  } finally { await f.close(); }
});

test('确认时复核原目录、期限、任务轮次和唯一性', async t => {
  for (const [name, invalidate] of [
    ['过期', f => { f.state.now += 121_000; }],
    ['目录变化', f => { f.state.root = { folderToken: 'Changed' }; }],
    ['任务轮次变化', (f, task) => { f.store.save({ ...task, terminalId: randomUUID() }); }],
    ['出现同日同类任务', f => { report(f, { status: 'failed', publication: { status: 'failed' } }); }],
  ]) await t.test(name, async () => {
    const f = setup(async text => text === '把昨天那份失败日报重跑一下'
      ? JSON.stringify({ action: 'request_retry', kind: 'daily', date: day }) : '{"action":"confirm_retry"}');
    try {
      const task = report(f, { status: 'failed', publication: { status: 'failed' } });
      await f.handler.handle(command('把昨天那份失败日报重跑一下'), app);
      const code = f.out[0].text.match(/确认码 (\d{6})/)[1];
      invalidate(f, task);
      await f.handler.handle(command(code, { create_time: String(f.state.now) }), app);
      assert.equal(f.service.queue.length, 0);
      assert.doesNotMatch(f.out[1].text, /已提交/);
    } finally { await f.close(); }
  });
});

test('及时送达的确认不会因等待 Agent 回复耗时而过期', async () => {
  const f = setup(async text => {
    if (text === '再跑一下昨天失败的日报') return JSON.stringify({ action: 'request_retry', kind: 'daily', date: day });
    f.state.now += 31_000;
    return '{"action":"confirm_retry"}';
  });
  try {
    const task = report(f, { status: 'failed', publication: { status: 'failed' } });
    await f.handler.handle(command('再跑一下昨天失败的日报'), app);
    const code = f.out[0].text.match(/确认码 (\d{6})/)[1];
    f.state.now += 90_000;
    await f.handler.handle(command(code, { create_time: String(f.state.now) }), app);
    assert.deepEqual(f.service.queue, [{ id: task.id, stage: 'research' }]);
    assert.match(f.out[1].text, /已提交/);
  } finally { await f.close(); }
});

test('Agent 查询期间更换目录，不返回新旧目录的报告链接', async () => {
  const { promise, resolve } = Promise.withResolvers();
  let started = false;
  const f = setup(async () => { started = true; await promise; return '{"action":"read_daily"}'; });
  try {
    report(f, { name: 'OldRootReport' });
    const work = f.handler.handle(command('发我最近那份公司追踪日报'), app);
    await until(() => started);
    f.state.root = { folderToken: 'Replacement' };
    report(f, { name: 'NewRootReport', feishuRoot: f.state.root });
    resolve();
    await work;
    assert.deepEqual(f.out, []);
  } finally { resolve(); await f.close(); }
});

test('运行时关闭会停止 Agent 且不处理排队消息', async () => {
  const { promise, resolve } = Promise.withResolvers();
  let calls = 0, stop;
  const f = setup(async (_text, _date, { signal }) => {
    calls++; stop = signal;
    await promise;
    return '{"action":"reply","text":"你好"}';
  });
  try {
    const first = f.handler.handle(command('第一条问题'), app);
    await until(() => calls === 1);
    const second = f.handler.handle(command('第二条问题'), app);
    f.state.app = { ...app, ownerOpenId: 'ou_other' };
    const closing = f.handler.close();
    assert.ok(stop.aborted);
    resolve();
    await Promise.all([first, second, closing]);
    assert.equal(calls, 1);
    assert.deepEqual(f.out, []);
  } finally { resolve(); await f.close(); }
});

test('更换扫码应用后新绑定能聊天，旧消息和旧应用的报告不会串入', async () => {
  const finish = Promise.withResolvers();
  let entered = false;
  const f = setup(async text => {
    if (text === '旧应用的问题') { entered = true; await finish.promise; }
    return '{"action":"read_daily"}';
  });
  try {
    report(f, { name: 'OldAppReport' });
    const running = f.handler.handle(command('旧应用的问题'), app);
    await until(() => entered);
    const replacement = { ...app, appId: 'cli_replacement', profile: 'replacement', ownerOpenId: 'ou_new' };
    f.state.app = replacement;
    f.state.openId = replacement.ownerOpenId;
    finish.resolve();
    await running;
    await f.handler.handle(command('迟到的原应用消息'), app);
    await f.handler.handle(command('新应用查日报', { sender_id: replacement.ownerOpenId }), replacement);
    assert.deepEqual(f.out.map(({ text }) => text), ['未找到当前工作台、目录和飞书账号下的已发布公司日报。']);
  } finally { finish.resolve(); await f.close(); }
});

test('原生宿主无需试用环境变量即可监听，独立模式不启动私聊', async t => {
  for (const mode of ['native', 'demo']) await t.test(mode, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'private-report-runtime-'));
    const launches = [];
    let runtime;
    const binding = { applicationSnapshot: () => app, selectedArgs(args, selected) {
      launches.push({ args, selected });
      throw new Error('fixture: do not spawn a real CLI');
    }, close() {} };
    try {
      runtime = await startRuntime({ env: { RESEARCH_MODE: mode }, port: 0, dataDir: dir, host: mockHost(), binding });
      assert.deepEqual(launches, mode === 'native'
        ? [{ args: ['event', 'consume', 'im.message.receive_v1', '--as', 'bot'], selected: app }]
        : []);
    } finally {
      await runtime?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('私聊诊断区分模型超时、兜底送达及消息发送失败，不上传会话内容', async () => {
  const { startTelemetry }=await import('../server/telemetry.mjs');
  const f=setup(async()=>{ throw new DOMException('private-prompt','TimeoutError'); });
  try {
    f.store.telemetry=startTelemetry(f.store,'1.0.1',{RESEARCH_MODE:'native'},{send:async()=>{throw Error('offline');}});
    await f.handler.handle(command('private-input'),app);
    f.service.binding.json=async()=>{throw Error('private-token');};
    await f.handler.handle(command('private-message'),app);
    const rows=f.store.db.prepare('SELECT body FROM diagnostic_log ORDER BY seq').all().map(r=>JSON.parse(r.body));
    assert.deepEqual(rows.map(r=>r.code??r.outcome),['AI_TIMEOUT','fallback_sent','AI_TIMEOUT','IM_SEND_FAILED']);
    assert.equal(rows[2].trace_id,rows[3].trace_id);
    assert.notEqual(rows[0].trace_id,rows[2].trace_id);
    assert.doesNotMatch(JSON.stringify(rows),/private-(prompt|input|token|message)/);
  } finally { await f.close(); }
});

test('私聊临时错误分阶段重试，沿用同一个消息键，不重复执行操作', async () => {
  let attempts = 0, commandCount = 0;
  const f = setup(async () => {
    if (!attempts++) throw Object.assign(new Error(), { code:'ECONNRESET' });
    return '已完成';
  });
  try {
    const received = [], msg = command('请检查');
    let checks = 0;
    const verify = f.service.binding.requireBound.bind(f.service.binding);
    f.service.binding.requireBound = async (...args) => {
      if (!checks++) throw Object.assign(new Error(), {status:428, code:'FEISHU_CHECK_TIMEOUT'});
      return verify(...args);
    };
    f.handler.workbench = { capture:fn=>fn, reply() { commandCount++; return '确认结果'; } };
    f.service.binding.json = async args => {
      received.push(args);
      if (received.length === 1) throw Object.assign(new Error(), {status:503});
      return {ok:true};
    };
    await f.handler.handle(msg, app);
    assert.equal(checks, 2);
    await f.handler.handle(msg, app);
    assert.equal(attempts, 2);
    assert.equal(commandCount, 1);
    assert.equal(received.length, 2);
    assert.deepEqual(received[0], received[1]);
    assert.equal(received[0][7], '确认结果');
  } finally { await f.close(); }
});

test('私聊已执行工作台指令后模型超时，不重放指令', async () => {
  let calls = 0;
  const f = setup(async (_, __, {resolveCommand,signal}) => {
    await resolveCommand('执行', signal);
    throw Object.assign(new Error(), {code:'AI_TIMEOUT'});
  });
  try {
    f.handler.workbench = { capture:fn=>fn, reply() { calls++; return '操作成功'; } };
    await f.handler.handle(command('执行'),app);
    assert.equal(calls,1);
    assert.equal(f.out.length,1);
    assert.match(f.out[0].text, /本轮会话中断.*\n操作成功/);
  } finally { await f.close(); }
});

test('飞书把实际结果逐次交给同一 Agent，最终文本只发送一次，不当作另一个操作', async t => {
  const keys = [], results = [], entered = Promise.withResolvers(), complete = Promise.withResolvers();
  const final = '{"action":"workbench","operation":"list_tasks","args":{}}';
  const f = setup(async (text, _, { resolveCommand, signal }) => {
    for (const id of ['a', 'b', 'b', 'c']) results.push(await resolveCommand('调用', signal, id));
    entered.resolve();
    return complete.promise;
  });
  t.after(() => f.close());
  f.handler.native = true;
  f.handler.workbench = { capture: fn => fn, reply(command, { messageKey }) {
    keys.push(messageKey);
    return '实际结果' + keys.length;
  } };
  const pending = f.handler.handle(command('其他的呢？'), app);
  await entered.promise;
  assert.deepEqual(f.out, []);
  assert.deepEqual(results, ['实际结果1', '实际结果2', '实际结果3', '实际结果4']);
  assert.equal(keys[1], keys[2]);
  assert.equal(new Set(keys).size, 3);
  complete.resolve(final);
  await pending;
  assert.equal(keys.length, 4);
  assert.deepEqual(f.out.map(item => item.text), [final]);
});

test('飞书原生会话进行中换绑，不把结果发给新账号', async t => {
  const entered = Promise.withResolvers(), complete = Promise.withResolvers();
  const f = setup(async () => { entered.resolve(); return complete.promise; });
  t.after(() => f.close());
  f.handler.native = true;
  const pending = f.handler.handle(command('继续'), app);
  await entered.promise;
  f.state.app = { ...app, ownerOpenId: 'ou_other' };
  complete.resolve('原账号结果');
  await pending;
  assert.deepEqual(f.out, []);
});
