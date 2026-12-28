import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { FeishuPrivateReportEvents } from '../server/feishu-private-report-events.mjs';

const eventKey = 'im.message.receive_v1';
const marker = `[event] ready event_key=${eventKey}`;
const pinned = { mode: 'custom', appId: 'cli_report1', profile: 'report-bot', ownerOpenId: 'ou_ownerA' };
const intervalMs = 25;
const event = content => ({ type: eventKey, content });
const ndjson = content => `${JSON.stringify(event(content))}\n`;

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  signals = [];
  exited = false;

  constructor(exitOnEof = true) {
    super();
    if (exitOnEof) this.stdin.on('finish', () => this.exit());
  }

  ready() { this.stderr.write(`${marker}\n`); }
  send(text) { this.stdout.write(ndjson(text)); }
  kill(signal) { this.signals.push(signal); return true; }
  exit() {
    if (this.exited) return;
    this.exited = true;
    this.emit('exit', 0, null);
    this.emit('close', 0, null);
  }
}

function setup(t, { exitOnEof = true, spawnChild, onEvent, probe, record, onStatus } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const children = [], launches = [], selections = [], received = [];
  const state = { selected: { ...pinned } };
  const binding = {
    command: '/fake/lark-cli.mjs',
    applicationSnapshot() {
      if (state.selected instanceof Error) throw state.selected;
      return state.selected;
    },
    selectedArgs(args, app) {
      selections.push({ args, app });
      return ['--profile', app.profile, ...args];
    },
  };
  const listener = new FeishuPrivateReportEvents(binding, onEvent ?? ((event, app) => received.push({ event, app })), {
    intervalMs, probe, record, onStatus,
    spawnChild: (...args) => {
      launches.push(args);
      const child = spawnChild ? spawnChild() : new FakeChild(exitOnEof);
      children.push(child);
      return child;
    },
  });
  t.after(async () => {
    for (const child of children) child.exit();
    await listener.close();
  });
  return { listener, children, launches, selections, received, state, binding, tick: (ms = intervalMs) => t.mock.timers.tick(ms) };
}

test('waits for QR registration, pins the new binding snapshot, and uses a piped no-shell launch', t => {
  const { listener, launches, selections, state, tick } = setup(t);
  state.selected = { ...pinned, mode: 'default' };
  listener.start();
  assert.equal(launches.length, 0);
  for (const invalid of [
    { appId: 'invalid' }, { appId: `${pinned.appId}\n` }, { profile: undefined }, { profile: '-- another' },
    { profile: { toString: () => pinned.profile } }, { ownerOpenId: undefined }, { ownerOpenId: 'not-an-open-id' },
  ]) {
    state.selected = { ...pinned, ...invalid };
    tick();
    assert.equal(launches.length, 0);
  }
  state.selected = { ...pinned, unnecessarySecret: 'not passed to callback' };
  tick();
  listener.start();
  const args = ['event', 'consume', eventKey, '--as', 'bot'];
  assert.deepEqual(selections, [{ args, app: pinned }]);
  assert(Object.isFrozen(selections[0].app));
  assert.equal(launches.length, 1);
  const [[command, argv, { env, ...options }]] = launches;
  assert.equal(command, process.execPath);
  assert.deepEqual(argv, ['/fake/lark-cli.mjs', '--profile', pinned.profile, ...args]);
  assert.deepEqual(options, { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  assert.equal(env.LARKSUITE_CLI_NO_UPDATE_NOTIFIER, '1');
  assert.equal(env.LARKSUITE_CLI_NO_SKILLS_NOTIFIER, '1');
});

test('requires the exact stderr ready line, bounds bytes on both pipes, and recovers at the next newline', t => {
  const { listener, children, received } = setup(t);
  listener.start();
  const [child] = children;
  child.stdout.write(`${marker}\n`); // The stdout marker is untrusted data.
  child.stderr.write(`${marker} not-exact\n[event] ready event_key=im.message.other_v1\n`);
  child.stderr.write(' '.repeat(100000));
  child.ready(); // A ready-line suffix on an oversized diagnostic is not readiness.
  child.send('too early');
  const crossing = ndjson('started before ready');
  child.stdout.write(crossing.slice(0, 20));
  assert.deepEqual(received, []);

  child.stderr.write(marker.slice(0, 12));
  child.stderr.write(`${marker.slice(12)}\r\n`);
  child.stdout.write(crossing.slice(20));
  child.stdout.write(' '.repeat(100_000));
  child.stdout.write(`${ndjson('oversized valid JSON')}not json\nnull\n[]\n42\n{}\n{"type":"other"}\n`);
  child.stdout.write(Buffer.concat([Buffer.from(`{"type":"${eventKey}","content":"`), Buffer.from([0xff]), Buffer.from('"}\n')]));
  assert.deepEqual(received, []);

  const content = '查日报';
  const bytes = Buffer.from(ndjson(content).replace('\n', '\r\n'));
  const split = bytes.indexOf(Buffer.from(content)) + 1;
  child.stdout.write(bytes.subarray(0, split));
  assert.deepEqual(received, []);
  child.stdout.write(bytes.subarray(split));
  assert.deepEqual(received, [{ event: event(content), app: pinned }]);
});

test('fences each event against the current binding and waits for the old child to exit before replacing it', t => {
  const { listener, children, received, state, tick } = setup(t, { exitOnEof: false });
  listener.start();
  const [old] = children;
  old.ready();
  old.send('old binding while current');
  // Swap to a different registered app between timer ticks, including its app-scoped owner.
  state.selected = { mode: 'custom', appId: 'cli_report2', profile: 'second-report-bot', ownerOpenId: 'ou_ownerB' };
  old.send('old binding after change');
  assert(old.stdin.writableEnded);
  tick();
  assert.equal(children.length, 1);
  old.send('while waiting to exit');
  old.exit();
  old.send('after exit');
  tick(intervalMs - 1);
  assert.equal(children.length, 1);
  tick(1);
  const replacement = children[1];
  assert.equal(children.length, 2);
  assert.deepEqual(received, [{ event: event('old binding while current'), app: pinned }]);
  replacement.send('replacement before ready');
  replacement.ready();
  old.send('stale after replacement is ready');
  replacement.send('replacement while current');
  assert.deepEqual(received, [
    { event: event('old binding while current'), app: pinned },
    { event: event('replacement while current'), app: state.selected },
  ]);
});

test('a profile-only change also fences subsequent lines of the same stdout chunk', t => {
  const seen = [];
  const { listener, children, state } = setup(t, { onEvent(event) {
    seen.push(event.content);
    state.selected.profile = 'new-report-profile';
  } });
  listener.start();
  const [child] = children;
  child.ready();
  child.stdout.write(ndjson('current profile') + ndjson('old profile'));
  assert.deepEqual(seen, ['current profile']);
  assert(child.stdin.writableEnded);
});

test('periodic checks retire an idle listener on unbinding and fail closed when selection cannot be read', t => {
  const { listener, children, received, state, tick } = setup(t);
  listener.start();
  children[0].ready();
  state.selected = { mode: 'default' };
  tick();
  assert(children[0].stdin.writableEnded);
  children[0].exit();
  tick(100);
  assert.equal(children.length, 1);
  state.selected = { ...pinned };
  tick();
  children[1].ready();
  state.selected = new Error('snapshot unavailable');
  children[1].send('fail closed');
  assert(children[1].stdin.writableEnded);
  assert.deepEqual(received, []);
});

test('backs off after launch throws, asynchronous spawn errors, and process exit', t => {
  let calls = 0;
  const { listener, children, launches, tick } = setup(t, { spawnChild() {
    if (++calls === 1) throw new Error('launch failure');
    return new FakeChild();
  } });
  listener.start();
  assert.equal(launches.length, 1);
  tick(intervalMs - 1);
  assert.equal(launches.length, 1);
  tick(1);
  children[0].emit('error', new Error('async launch failure'));
  tick();
  tick(intervalMs - 1);
  assert.equal(launches.length, 2);
  tick(1);
  children[1].exit();
  tick(); tick(); tick();
  tick(intervalMs - 1);
  assert.equal(launches.length, 3);
  tick(1);
  assert.equal(launches.length, 4);
});

test('close requests stdin EOF, falls back to SIGTERM exactly once, and awaits exit', async t => {
  const { listener, children, received, tick } = setup(t, { exitOnEof: false });
  listener.start();
  const [child] = children;
  child.ready();
  let closed = false;
  const closing = listener.close().then(() => { closed = true; });
  const alsoClosing = listener.close();
  assert(child.stdin.writableEnded);
  assert.deepEqual(child.signals, []);
  child.send('during close');
  tick(1000);
  assert.deepEqual(child.signals, ['SIGTERM']);
  await Promise.resolve();
  assert.equal(closed, false);
  child.exit();
  await Promise.all([closing, alsoClosing]);
  listener.start();
  tick(2000);
  assert.deepEqual(child.signals, ['SIGTERM']);
  assert.equal(children.length, 1);
  assert.deepEqual(received, []);
});

test('graceful EOF needs no signal, and callback errors do not escape the stream', async t => {
  const seen = [];
  const { listener, children, tick } = setup(t, { onEvent(event) {
    seen.push(event.content);
    if (event.content === 'sync') throw new Error('sync callback failure');
    if (event.content === 'async') return Promise.reject(new Error('async callback failure'));
  } });
  listener.start();
  const [child] = children;
  child.ready();
  child.stdout.write(ndjson('sync') + ndjson('async') + ndjson('next'));
  assert.deepEqual(seen, ['sync', 'async', 'next']);
  await listener.close();
  tick(1000);
  assert.deepEqual(child.signals, []);
  assert.equal(children.length, 1);
});

test('仅明确拒绝当前应用的单聊权限才标记补授权，重连恢复后清除', t => {
  const { listener, children, binding, tick } = setup(t);
  listener.start();
  const child = children[0];
  child.ready();
  child.stderr.write('network timeout\naccess denied: im:message:send_as_bot\n');
  assert.equal(binding.privateChatPermissionIssue, undefined);
  child.stderr.write('99991672 Access denied: im:message.p2p_msg:readonly\n');
  assert.deepEqual(binding.privateChatPermissionIssue, pinned);
  child.exit();
  tick();
  children[1].ready();
  assert.equal(binding.privateChatPermissionIssue, undefined);
});

test('私聊监听启动超时后先关闭旧进程，重连就绪清除断开提示',async t=>{
  const {listener,binding,children,tick}=setup(t);
  listener.start();
  tick(60_000);
  assert.deepEqual(binding.privateChatDisconnected,pinned);
  assert.ok(children[0].stdin.writableEnded);
  children[0].exit();
  tick();
  children[1].ready();
  assert.equal(binding.privateChatDisconnected,undefined);
  await listener.close();
});

test('飞书进程未退出时识别短暂断线并记录恢复耗时，切换绑定不沿用旧状态', async t => {
  const { connectionMarkers } = await import('../server/feishu-chat-health.mjs');
  const markers = connectionMarkers([
    '2026/01/01 14:56:22 [SDK ERROR] receive message failed, err: websocket: close 1006 (abnormal closure): secret',
    '2026/01/01 14:56:22 [SDK] disconnected to wss://private',
    '2026/01/01 14:56:35 [SDK] connected to wss://private',
  ].join('\n'), 0);
  const log = [];
  const { listener, children, state } = setup(t, { probe: async () => ({ markers }), record: e => log.push(e) });
  listener.start(); children[0].ready(); await Promise.resolve();
  assert.equal(listener.connection().durationMs, 13000);
  assert.equal(listener.connection().state, 'connected');
  assert.deepEqual(log, [{ status: 'reconnecting', code: 'ws_1006' }, { status: 'restored', code: 'ws_1006', durationMs: 13000 }]);
  state.selected = { ...pinned, ownerOpenId: 'ou_other' };
  assert.equal(listener.connection(), null);
});

test('飞书空闲不重启，连续两次订阅丢失才重建监听', async t => {
  let missing = false;
  const { listener, children, tick } = setup(t, { probe: async () => ({ missing, markers: [] }) });
  listener.start(); children[0].ready(); await Promise.resolve();
  tick(); await Promise.resolve();
  missing = true;
  tick(); await Promise.resolve();
  assert.equal(children[0].stdin.writableEnded, false);
  tick(); await Promise.resolve();
  assert.equal(children[0].stdin.writableEnded, true);
  children[0].exit(); tick();
  assert.equal(children.length, 2);
  assert.equal(listener.connection().state, 'reconnecting');
});

test('启动前退出只记录一次退出信息，重连就绪后记录断线阶段',t=>{
  const rows=[];
  const {listener,children,tick}=setup(t,{onStatus:(status,operation,details)=>rows.push({status,operation,...details})});
  listener.start();
  children[0].emit('exit',17,null);
  children[0].emit('close',17,null);
  assert.equal(rows.filter(r=>r.status==='connection_failed').length,1);
  assert.equal(rows.at(-1).exitCode,17);
  assert.equal(rows.at(-1).ready,false);
  tick();
  children[1].ready();
  children[1].emit('exit',null,'SIGTERM');
  assert.equal(rows.at(-1).ready,true);
  assert.equal(rows.at(-1).signal,'SIGTERM');
  assert.equal(rows.at(-1).operation,'listener_disconnected');
});

test('restored binding waits for private CLI preparation and does not launch after close', async t => {
  const { listener, binding, launches } = setup(t);
  const gate = Promise.withResolvers();
  binding.preparingCLI = gate.promise;
  listener.start();
  assert.equal(launches.length, 0);
  await listener.close();
  gate.resolve();
  await gate.promise;
  assert.equal(launches.length, 0);
});

test('a saved profile starts one consumer once the private CLI is ready', async t => {
  const { listener, binding, launches } = setup(t);
  const gate = Promise.withResolvers();
  binding.preparingCLI = gate.promise;
  listener.start(); listener.start();
  assert.equal(launches.length, 0);
  gate.resolve();
  await gate.promise;
  assert.equal(launches.length, 1);
});

test('飞书策略受限时不启动监听，授权恢复后在同一绑定只启动一次',async t=>{
  const changes=[];
  const {listener,children,binding,tick}=setup(t,{onStatus:(...args)=>changes.push(args)});
  let reason='policy';
  binding.listenerAuthorization=async ()=>reason;
  listener.start();
  await Promise.resolve();
  tick(); await Promise.resolve();
  assert.equal(children.length,0);
  assert.equal(listener.connection().state,'authorization');
  assert.deepEqual(changes,[['waiting_authorization','listener_verify',{authorization:'policy'}]]);
  reason='verified';
  tick(); await Promise.resolve();
  children[0].ready();
  tick(); await Promise.resolve();
  assert.equal(children.length,1);
  assert.equal(changes.at(-1)[0],'ready');
  assert.equal(binding.privateChatDisconnected,undefined);
  assert.equal(listener.connection().state,'connected');
});

test('监听校验进行时不并发，换绑和关闭后迟到的授权不可启动原进程',async t=>{
  const {listener,children,binding,state,tick}=setup(t);
  const checks=[];
  binding.listenerAuthorization=()=>new Promise(resolve=>checks.push(resolve));
  listener.start();
  tick();
  assert.equal(checks.length,1);
  state.selected={...pinned,ownerOpenId:'ou_other'};
  tick();
  checks[0]('verified');
  await Promise.resolve();
  assert.equal(children.length,0);
  await listener.close();
  checks[1]('verified');
  await Promise.resolve();
  assert.equal(children.length,0);
});

test('监听退出码 2 分类末行且不保留命令、账号或凭证',t=>{
  const rows=[];
  const {listener,children}=setup(t,{onStatus:(status,operation,details)=>rows.push({status,operation,...details})});
  listener.start();
  children[0].stderr.write('Usage: private-user\nunknown fl');
  children[0].stderr.write('ag: --private-token');
  children[0].emit('exit',2,null);
  const r=rows.at(-1);
  assert.deepEqual([r.listenerCause,r.listenerIssue,r.operation,r.exitCode],['exit','arguments','listener_startup',2]);
  assert.doesNotMatch(JSON.stringify(rows),/private-user|private-token/);
});

test('同一退出码按飞书监听配置、网络或未知原因细分，不上传输出',async t=>{
  for (const [message,issue] of [['failed to parse config','invalid_config'],['x509: certificate expired','tls_proxy'],
    ['websocket: bad handshake','websocket'],['unspecified','other']]) {
    const rows=[];
    const {listener,children,binding}=setup(t,{onStatus:(status,operation,details)=>rows.push(details)});
    binding.listenerAuthorization=async()=>'verified';
    listener.start();
    await Promise.resolve();
    children[0].stderr.write(message+' sensitive-profile');
    children[0].emit('exit',3,null);
    const r=rows.at(-1);
    assert.deepEqual([r.listenerIssue,r.exitCode,r.listenerConfig],[issue,3,issue==='invalid_config'?issue:'verified']);
    assert.doesNotMatch(JSON.stringify(rows),/sensitive-profile/);
    await listener.close();
    t.mock.timers.reset();
  }
});
