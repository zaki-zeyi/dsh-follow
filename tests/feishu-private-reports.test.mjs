import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
function setup(askAgent) {
  const f = fixture(), out = [], state = { app, root, openId: app.ownerOpenId, verifyDeferred: false };
  f.service.cloudOnly = true;
  f.service.privateReportsAppId = app.appId;
  f.service.binding = {
    applicationSnapshot: () => state.app,
    async requireBound(expected, options) {
      assert.deepEqual(expected, app); assert.deepEqual(options, { allowDeferred: false });
      await state.authGate?.();
      return { appId: state.app.appId, openId: state.openId, verifyDeferred: state.verifyDeferred };
    },
    async json(args, expected) {
      assert.deepEqual(expected, app); assert.deepEqual(args.slice(0, 6), ['im', '+messages-send', '--as', 'bot', '--user-id', app.ownerOpenId]);
      out.push({ text: args[7], key: args[9] }); return { ok: true };
    },
  };
  f.service.feishuSettings = () => state.root;
  f.service.nativeSessions = { ownsBoundSession: session => session === 'session-original' };
  f.service.drain = () => {};
  const handler = new FeishuPrivateReports(f.service, { now: () => now, askAgent });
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

test('私聊只返回归属可证的公司日报链接，使用北京时间发送日，不泄露任务或其他账号', async () => {
  const f = setup();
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
    await f.handler.handle(command('查日报'), app);
    assert.equal(f.out[0].text, `公司追踪日报 · 2026-12-11\n${document('New')}\n\n公司追踪日报 · 2026-12-10\n${document('Old')}`);
    await f.handler.handle(command('查日报 2026-12-10'), app);
    assert.match(f.out[1].text, /Old$/);
    assert.equal(f.service.queue.length, 0);
  } finally { await f.close(); }
});

test('未知、群聊、他人、旧消息、编辑消息和换绑期间不答复或执行', async () => {
  const f = setup();
  try {
    for (const event of [command('启动任务'), command('重试日报 2026-02-31'), command('查日报', { chat_type: 'group' }),
      command('查日报', { sender_id: 'ou_other' }), command('查日报', { sender_type: 'bot' }),
      command('查日报', { create_time: String(now - 301_000) }), command('查日报', { update_time: String(now + 1) })]) {
      await f.handler.handle(event, app);
    }
    f.state.verifyDeferred = true;
    await f.handler.handle(command('查日报'), app);
    f.state.verifyDeferred = false;
    f.state.authGate = () => { f.state.root = { folderToken: 'New' }; };
    await f.handler.handle(command('查日报'), app);
    assert.deepEqual(f.out, []);
    assert.equal(f.service.queue.length, 0);
  } finally { await f.close(); }
});

test('只重试失败的原会话，同一消息跨处理器去重，绑定变化时不向原会话下发', async () => {
  const f = setup();
  try {
    const task = report(f, { status: 'failed', kind: 'weekly', publication: { status: 'failed' }, prompt: '只复用原来保存的要求' });
    const message = command(`重试周报 ${day}`);
    await f.handler.handle(message, app);
    assert.match(f.out[0].text, /已提交/);
    assert.deepEqual(f.service.queue, [{ id: task.id, stage: 'research' }]);
    assert.equal(f.store.get(task.id).nativeSessionId, task.nativeSessionId);
    assert.equal(f.store.get(task.id).prompt, task.prompt);
    assert.equal(f.store.get(task.id).privateBriefingRetry, true);
    const resumed = new FeishuPrivateReports(f.service, { now: () => now });
    await resumed.handle(message, app);
    await resumed.close();
    assert.equal(f.out.length, 1);
    const next = f.service.queue.shift();
    let starts = 0;
    f.service.researcher.run = async () => { starts++; };
    f.state.root = { folderToken: 'Changed' };
    await f.service.execute(next.id, next.stage, new AbortController().signal);
    assert.equal(starts, 0);
    assert.equal(f.store.get(task.id).status, 'failed');
  } finally { await f.close(); }
});

test('原会话丢失、日期有歧义、草稿属于其他账号时不提交重试', async () => {
  const f = setup();
  try {
    const defaults = { status: 'failed', publication: { status: 'failed' } };
    report(f, { ...defaults, date: '2026-12-08', nativeSessionId: 'session-missing' });
    report(f, defaults); report(f, defaults);
    f.service.queuedSaves = { async close() {}, retry() { assert.fail('不应恢复其他账号草稿'); } };
    report(f, { ...defaults, date: '2026-12-09', queuedSave: { appId: app.appId, ownerOpenId: 'ou_other' } });
    for (const date of ['2026-12-08', '2026-12-09', day]) await f.handler.handle(command(`重试日报 ${date}`), app);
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

test('Agent 忽略未授权入站，无法重试原任务，失败详情不回传', async () => {
  let calls = 0;
  const f = setup(async () => {
    if (++calls === 1) return JSON.stringify({ action: 'retry', kind: 'daily', date: day });
    throw new Error('internal error credential fixture');
  });
  try {
    const task = report(f, { status: 'failed', publication: { status: 'failed' } });
    for (const props of [{ chat_type: 'group' }, { sender_id: 'ou_other' }, { message_type: 'image' },
      { create_time: String(now - 301_000) }, { update_time: String(now + 1) }, { content: 'a'.repeat(4001) }]) {
      await f.handler.handle(command('能帮我看看这个吗？', props), app);
    }
    f.state.openId = 'ou_other';
    await f.handler.handle(command('你好'), app);
    f.state.openId = app.ownerOpenId;
    assert.equal(calls, 0);
    await f.handler.handle(command('要不帮我把昨天失败的再跑一遍？'), app);
    await f.handler.handle(command('你好'), app);
    assert.equal(f.service.queue.length, 0);
    assert.equal(calls, 2);
    assert.deepEqual(f.out.map(reply => reply.text), Array(2).fill('暂时无法生成回复。请检查工作台的 DSH 模型配置，或稍后重试。'));
    await f.handler.handle(command(`重试日报 ${day}`), app);
    assert.equal(f.service.queue[0].id, task.id);
    assert.equal(calls, 2);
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

test('原生服务通过已选测试应用的事件子进程接收私聊，使用同一应用回信', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'private-report-runtime-'));
  const eventFile = join(dir, 'fixture-event.json'), binary = join(dir, 'fixture-cli.mjs');
  writeFileSync(binary, `import { existsSync, readFileSync } from 'node:fs';
    if (JSON.stringify(process.argv.slice(2)) !== ${JSON.stringify(JSON.stringify(['--profile', app.profile, 'event', 'consume', 'im.message.receive_v1', '--as', 'bot']))}) process.exit(2);
    process.stdin.on('end', () => process.exit(0));
    process.stdin.resume();
    console.error('[event] ready event_key=im.message.receive_v1');
    const tick = setInterval(() => {
      if (!existsSync(${JSON.stringify(eventFile)})) return;
      console.log(readFileSync(${JSON.stringify(eventFile)}, 'utf8'));
      clearInterval(tick);
    }, 20);`);
  const replies = [];
  const binding = {
    command: binary, applicationSnapshot: () => app, selectedArgs: args => ['--profile', app.profile, ...args],
    async requireBound() { return { appId: app.appId, openId: app.ownerOpenId }; },
    async json(args, application) { assert.deepEqual(application, app); replies.push(args); return { ok: true }; },
    close() {},
  };
  let runtime;
  try {
    runtime = await startRuntime({ env: { RESEARCH_MODE: 'native', DSH_FOLLOW_FEISHU_DM_APP_ID: app.appId },
      port: 0, dataDir: dir, host: mockHost(), binding });
    runtime.service.setFeishuSettings({ folderUrl: 'https://example.feishu.cn/drive/folder/Root' });
    report({ store: runtime.service.store }, { name: 'FixtureDaily' });
    await until(() => runtime.service.store.runtimeLogs({ feishu: true })
      .some(row => row.event === 'feishu.private_reports.listener' && row.details.status === 'ready'));
    writeFileSync(eventFile, JSON.stringify(command('查日报', { create_time: String(Date.now()) })));
    await until(() => replies.length > 0);
    assert.equal(replies.length, 1);
    assert.deepEqual(replies[0].slice(0, 6), ['im', '+messages-send', '--as', 'bot', '--user-id', app.ownerOpenId]);
    assert.match(replies[0][7], /FixtureDaily$/);
  } finally {
    await runtime?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
