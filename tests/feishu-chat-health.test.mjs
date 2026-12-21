import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { larkRuntimeDir, probeFeishu } from '../server/feishu-chat-health.mjs';

const openClaw = ['OPENCLAW_HOME', 'OPENCLAW_STATE_DIR', 'OPENCLAW_CONFIG_PATH',
  'OPENCLAW_SERVICE_MARKER', 'OPENCLAW_SERVICE_VERSION', 'OPENCLAW_GATEWAY_PORT', 'OPENCLAW_SHELL'];
const hermes = ['HERMES_HOME', 'HERMES_GATEWAY_TOKEN', 'HERMES_SESSION_KEY'];

test('uses the CLI config root and exact workspace selectors in CLI priority order', () => {
  const home = join(tmpdir(), 'user'), local = join(home, '.lark-cli');
  assert.equal(larkRuntimeDir({}, home), local);
  assert.equal(larkRuntimeDir({ OPENCLAW_CLI: '0', HERMES_QUIET: 'true', HERMES_EXEC_ASK: '0',
    LARK_CHANNEL: 'false', HERMES_HOME: '', LARKSUITE_CLI_CONFIG_DIR: '' }, home), local);
  assert.equal(larkRuntimeDir({ HERMES_HOME: 'other/path' }, home), join(local, 'hermes'));
  const root = join(home, 'custom config');
  const env = { LARKSUITE_CLI_CONFIG_DIR: root };
  assert.equal(larkRuntimeDir(env), root);
  env.LARK_CHANNEL = '1';
  assert.equal(larkRuntimeDir(env), join(root, 'lark-channel'));
  for (const name of [...hermes, 'HERMES_QUIET', 'HERMES_EXEC_ASK']) {
    assert.equal(larkRuntimeDir({ ...env, [name]: '1' }), join(root, 'hermes'), name);
  }
  for (const name of [...openClaw, 'OPENCLAW_CLI']) {
    assert.equal(larkRuntimeDir({ ...env, HERMES_HOME: 'x', [name]: '1' }), join(root, 'openclaw'), name);
  }
});

test('a live subscriber follows its Hermes bus through connection and disconnect without falling back to another bus', async t => {
  const root = await mkdtemp(join(tmpdir(), 'feishu-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const key of [...openClaw, 'OPENCLAW_CLI', 'HERMES_HOME', 'LARKSUITE_CLI_CONFIG_DIR']) {
    const previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    delete process.env[key];
  }
  process.env.HERMES_HOME = join(root, 'agent');
  process.env.LARKSUITE_CLI_CONFIG_DIR = root;
  const appId = 'cli_report1', pid = 4321;
  const status = { apps: [{ app_id: appId, running: true, uptime_sec: 300,
    consumers: [{ pid, event_key: 'im.message.receive_v1' }] }] };
  const binding = {
    command: process.execPath,
    selectedArgs: () => ['-e', 'console.log(' + JSON.stringify(JSON.stringify(status)) + ')'],
  };
  const run = { application: { appId }, child: { pid }, startedAt: Date.now() - 60000, controller: new AbortController() };
  const local = join(root, 'events', appId), active = join(root, 'hermes', 'events', appId);
  const at = Math.floor(Date.now() / 1000) * 1000 - 3000;
  const stamp = ms => {
    const d = new Date(ms), pad = n => String(n).padStart(2, '0');
    return [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join('/') + ' ' +
      [d.getHours(), d.getMinutes(), d.getSeconds()].map(pad).join(':');
  };
  const up = stamp(at) + ' [SDK] connected to wss://example.test\n';
  const down = stamp(at + 1000) + ' [SDK ERROR] receive message failed, err: websocket: close 1006\n';
  await mkdir(local, { recursive: true });
  await writeFile(join(local, 'bus.log'), up);
  await assert.rejects(probeFeishu(binding, run), { code: 'ENOENT' });
  await mkdir(active, { recursive: true });
  await writeFile(join(active, 'bus.log'), up);
  assert.deepEqual(await probeFeishu(binding, run), { markers: [{ at, reason: null }] });
  run.checkedThrough = at + 1;
  await writeFile(join(active, 'bus.log'), up + down);
  assert.deepEqual(await probeFeishu(binding, run), { markers: [{ at: at + 1000, reason: 'ws_1006' }] });
});
