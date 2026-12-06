// Offline, opt-in real-host acceptance. Run with Node >=22.13 from Linux with
// dbus-run-session, dbus-send and gnome-keyring-daemon installed, after installing
// the project's existing dependencies. Use the real DSH CLI JS, not a wrapper:
// DSH_CLI_PATH=/path/to/@deepseek-ai/dsh/lib/bin.js node scripts/native-openapi-host-acceptance.mjs
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { actor, appSecret, userToken, refreshToken, rootFolder, dailyFolder, company, sourceId, sourceContent, reportContent, legacyMarkdown, docURL } from '../tests/fixtures/native-openapi-vendor.mjs';

const script = fileURLToPath(import.meta.url);
const packageRoot = realpathSync(resolve(process.env.DSH_OPENAPI_PACKAGE_ROOT ?? resolve(dirname(script), '..')));
const packageManifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
assert.equal(packageManifest.name, 'dsh-industry-research');
const fromPackage = path => import(pathToFileURL(join(packageRoot, path)));
const marker = '.offline-acceptance';
const profileName = 'native-openapi-test';
const shutdown = new AbortController();
const stopOnSignal = signal => shutdown.abort(new Error(`Acceptance interrupted by ${signal}`));

function realCli() {
  if (!process.env.DSH_CLI_PATH) throw new Error('Set DSH_CLI_PATH to the installed @deepseek-ai/dsh/lib/bin.js (not a shell wrapper that can override DSH_HOME).');
  try {
    const cli = realpathSync(process.env.DSH_CLI_PATH);
    const root = dirname(dirname(cli));
    const metadata = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    if (metadata.name === '@deepseek-ai/dsh' && resolve(root, metadata.bin.dsh) === cli) return cli;
  } catch { /* Report the required entry without running the supplied path. */ }
  throw new Error('DSH_CLI_PATH is not the installed @deepseek-ai/dsh CLI JavaScript entry.');
}

function childResult(child) {
  const ended = new Promise((done, reject) => {
    child.once('error', reject);
    child.once('close', (status, signal) => done({ status, signal }));
  });
  ended.catch(() => {}); // Awaited during cleanup; keep early spawn errors handled.
  return ended;
}

async function stop(child, ended) {
  if (!child?.pid) return;
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  const timeout = new AbortController();
  try {
    if (await Promise.race([ended.then(() => true), delay(3000, false, { signal: timeout.signal })])) return;
  } finally { timeout.abort(); }
  child.kill('SIGKILL');
  await ended;
}

const listen = server => new Promise((done, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => done(server.address().port));
});
const close = server => server && new Promise(done => {
  server.close(done);
  server.closeAllConnections();
});

async function until(description, fn, child, timeout = 40_000) {
  const deadline = Date.now() + timeout;
  do {
    shutdown.signal.throwIfAborted();
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`${description}: process exited (${child.exitCode ?? child.signalCode})`);
    }
    const value = await fn();
    if (value) return value;
    await delay(100, undefined, { signal: shutdown.signal });
  } while (Date.now() < deadline);
  throw new Error(`Timed out: ${description}`);
}

async function isolatedRun(dir, cli) {
  const dataDir = join(dir, 'workbench');
  const env = { ...process.env };
  const traceFile = join(dir, 'vendor.jsonl');
  const trace = () => existsSync(traceFile)
    ? readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  let daemon, daemonEnded, host, hostEnded, model, grants, seeded = false;
  let hostLog = '', keyringLog = '', modelFailure, sourceReads = 0, submissions = 0;
  const onInt = () => stopOnSignal('SIGINT'), onTerm = () => stopOnSignal('SIGTERM');
  process.on('SIGINT', onInt); process.on('SIGTERM', onTerm);
  try {
    daemon = spawn('gnome-keyring-daemon', ['--foreground', '--unlock', '--components=secrets', `--control-directory=${env.GNOME_KEYRING_CONTROL}`], {
      cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'],
    });
    daemonEnded = childResult(daemon);
    await new Promise((done, reject) => { daemon.once('spawn', done); daemon.once('error', reject); });
    daemon.stdout.resume();
    daemon.stderr.on('data', chunk => { keyringLog = (keyringLog + chunk).slice(-2000); });
    daemon.stdin.on('error', () => {});
    daemon.stdin.end(`offline-${randomUUID()}`);
    await until('temporary Secret Service did not claim org.freedesktop.secrets on the private D-Bus', () => {
      const result = spawnSync('dbus-send', ['--session', '--print-reply', '--reply-timeout=1000', '--dest=org.freedesktop.DBus',
        '/org/freedesktop/DBus', 'org.freedesktop.DBus.GetConnectionUnixProcessID', 'string:org.freedesktop.secrets'], { env, encoding: 'utf8' });
      if (result.error) throw result.error;
      return Number(/uint32 (\d+)/.exec(result.stdout)?.[1]) === daemon.pid;
    }, daemon, 8_000);

    const [{ createFeishuOsCredentials }, { FeishuOpenApiGrants }, { dataIdentity }, { Store }, { requiredScopes }] = await Promise.all([
      fromPackage('server/feishu-os-credentials.mjs'), fromPackage('server/feishu-openapi-grants.mjs'), fromPackage('server/runtime.mjs'),
      fromPackage('server/store.mjs'), fromPackage('server/feishu-binding.mjs'),
    ]);
    const identity = dataIdentity(dataDir);
    grants = new FeishuOpenApiGrants({ credentials: createFeishuOsCredentials(identity), client: ({ appId, appSecret: secret }) => ({
      async verifySameOwner(token, ownerOpenId) {
        assert.deepEqual([appId, secret, token, ownerOpenId], [actor.appId, appSecret, userToken, actor.ownerOpenId]);
        return { openId: actor.ownerOpenId };
      },
    }) });
    // Seed only this known synthetic app/owner through the genuine provider;
    // the host below reads the grant independently in another Node process.
    try {
      await grants.authorize(actor, appSecret, { accessToken: userToken, refreshToken, scopes: requiredScopes,
        expiresAt: Date.now() + 600_000, refreshExpiresAt: Date.now() + 3_600_000 });
      seeded = true;
    } catch (error) {
      throw new Error(`Private Secret Service owned by gnome-keyring-daemon, but genuine @napi-rs/keyring could not seed the disposable grant (${error.code ?? error.message}).`);
    }

    const historicalId = randomUUID();
    const historicalReport = { title: '离线历史报告', summary: '合成摘要', markdown: legacyMarkdown, version: 1 };
    const root = { rootName: '信息追踪平台', folderToken: rootFolder };
    mkdirSync(dataDir);
    const store = new Store(join(dataDir, 'research.sqlite'));
    try {
      store.saveSetting('feishu-application', actor);
      store.saveSetting('feishu', root);
      store.save({ id: historicalId, createdAt: '2026-01-01T00:00:00.000Z', direction: historicalReport.title, sources: '合成资料', status: 'ready', stage: 'done', mode: 'codex',
        cloudOnly: false, nativeSession: false, feishuApp: actor, feishuRoot: root, report: historicalReport, runs: [],
        publication: { target: 'feishu', owner: 'agent', status: 'not_requested' } });
    } finally { store.close(); }

    const profile = join(env.DSH_HOME, 'profiles', profileName);
    mkdirSync(join(profile, 'node_modules'), { recursive: true });
    writeFileSync(join(profile, 'package.json'), JSON.stringify({ name: 'native-openapi-host-test', private: true,
      dependencies: { 'dsh-industry-research': `link:${packageRoot}` },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-industry-research'] } },
    }));
    symlinkSync(packageRoot, join(profile, 'node_modules', 'dsh-industry-research'), 'dir');
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const tripwire = join(bin, 'lark-cli');
    writeFileSync(tripwire, '#!/bin/sh\nprintf "lark-cli invoked\\n" >> "$DSH_HOME/cli-invoked"\nexit 99\n', { mode: 0o700 });

    const modelPort = await listen(model = createServer(async (req, res) => {
      try {
        let text = ''; for await (const part of req) text += part;
        if (!req.url.includes('/messages')) { res.writeHead(404).end(); return; }
        const body = JSON.parse(text);
        const input = JSON.stringify(body.messages ?? []).replaceAll('\\\\', '\\');
        const match = [...input.matchAll(/请读取 (.+?prompt-[a-f0-9-]+\.txt)，按照/g)].at(-1);
        if (match && body.tools?.length && !submissions) {
          // Same native prompt + SSE pattern as native-host-acceptance.mjs. The
          // fixture actually runs the two workbench clients from the prompt.
          const promptPath = withinSessions(match[1]);
          const prompt = readFileSync(promptPath, 'utf8');
          const read = /只用 node ("[^"\r\n]+") ("[^"\r\n]+") "飞书文档链接"/.exec(prompt);
          const save = /经 stdin 执行 node ("[^"\r\n]+") ("[^"\r\n]+")/.exec(prompt);
          assert.ok(read && save, 'Native prompt did not provide OpenAPI read/queued-save clients');
          assert.ok(prompt.includes(docURL(sourceId)), 'Synthetic document was not admitted to the task');
          assert.doesNotMatch(prompt, /(?:lark-cli|--profile research-offline-host)/);
          assert.equal((await runClient(read, [docURL(sourceId)])).trim(), sourceContent);
          sourceReads++;
          assert.deepEqual(JSON.parse(await runClient(save, [], { report: reportContent, facts: [], partial: true })), { accepted: true });
          submissions++;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const [event, data] of [
          ['message_start', { message: { id: 'offline_native_test', type: 'message', role: 'assistant', model: 'deepseek-flash', content: [], usage: { input_tokens: 1, output_tokens: 0 } } }],
          ['content_block_start', { index: 0, content_block: { type: 'text', text: '' } }],
          ['content_block_delta', { index: 0, delta: { type: 'text_delta', text: '离线合成报告已提交。' } }],
          ['content_block_stop', { index: 0 }],
          ['message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } }],
          ['message_stop', {}],
        ]) res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
        res.end();
      } catch (error) {
        modelFailure = error;
        res.writeHead(500).end();
      }
    }));

    function withinSessions(path) {
      const full = realpathSync(path);
      assert.ok(full.startsWith(join(dataDir, 'sessions') + sep), 'Model fixture may only read or execute disposable session files');
      return full;
    }
    function runClient(match, extra, input) {
      const command = withinSessions(JSON.parse(match[1])), config = withinSessions(JSON.parse(match[2]));
      assert.ok(['feishu-task-read-client.mjs', 'queued-save-client.mjs'].includes(basename(command)));
      assert.equal(dirname(command), dirname(config));
      return new Promise((done, reject) => {
        const client = execFile(process.execPath, [command, config, ...extra], { cwd: dir, env, timeout: 20_000 }, (error, stdout, stderr) => {
          if (error) reject(new Error(`Workbench client ${basename(command)} failed: ${stderr || error.message}`));
          else done(stdout);
        });
        client.stdin.on('error', reject);
        client.stdin.end(input === undefined ? undefined : JSON.stringify(input));
      });
    }

    // Reserve an ephemeral loopback port as in the existing host acceptance;
    // never use the developer's existing GUI endpoint.
    const probe = createServer();
    const port = await listen(probe);
    await close(probe);
    const patch = join(dir, 'patch.json');
    writeFileSync(patch, JSON.stringify([
      { id: 'dsh-industry-research', config: { dataDir } },
      { id: 'agent-preset-registry', config: { default: 'cordis' } },
      { id: 'agent-default-model', config: { provider: 'deepseek-official', model: 'deepseek-flash' } },
      { id: 'llm-deepseek-account', disabled: true },
      { id: 'llm-deepseek', config: { baseURL: `http://127.0.0.1:${modelPort}`, apiKeyEnv: 'DSH_NATIVE_ACCEPTANCE_KEY' } },
    ]));
    const preload = new URL('../tests/fixtures/native-openapi-vendor.mjs?install', import.meta.url).href;
    host = spawn(process.execPath, ['--expose-internals', cli, '--profile', profileName, '--patch', patch, '--no-open', '--port', String(port)], {
      cwd: dir, env: { ...env, PATH: `${bin}:${env.PATH}`, LARK_CLI_COMMAND: tripwire, NODE_OPTIONS: `--import=${preload}`,
        DSH_NATIVE_ACCEPTANCE_KEY: 'sk-' + 'a'.repeat(32) }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    hostEnded = childResult(host);
    for (const stream of [host.stdout, host.stderr]) stream.on('data', chunk => { hostLog = (hostLog + chunk).slice(-9000); });
    await new Promise((done, reject) => { host.once('spawn', done); host.once('error', reject); });
    const hostURL = `http://127.0.0.1:${port}`;
    const get = (url, options) => fetch(url, { redirect: 'error', signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(5000)]), ...options });
    const status = await until('real DSH native plugin status', async () => {
      if (!trace().some(row => row.event === 'preload' && row.pid === host.pid)) return;
      let value;
      try { value = await (await get(`${hostURL}/industry-research/status`)).json(); }
      catch (error) { if (error instanceof SyntaxError || error.cause?.code === 'ECONNREFUSED') return; throw error; }
      if (value.state === 'error') throw new Error(value.message);
      return value.state === 'ready' && value;
    }, host);
    assert.equal(status.owned, true);
    assert.equal(Number(readFileSync(join(dataDir, '.runtime.lock'), 'utf8')), host.pid);
    assert.match(status.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    const api = async (path, method = 'GET', body, expected = 200) => {
      const response = await get(`${status.url}/api/${path}`, { method, ...(body === undefined ? {} : {
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      }) });
      const text = await response.text();
      assert.equal(response.status, expected, `${method} /api/${path}: ${text.slice(0, 600)}`);
      return JSON.parse(text);
    };
    const health = await api('health');
    assert.deepEqual([health.transport, health.feishuTransport, health.dataIdentity], ['dsh-native', 'openapi', identity]);
    assert.equal((await api('feishu-cli')).status, 'not_required');
    const binding = await api('feishu-binding');
    assert.deepEqual([binding.transport, binding.bound, binding.appId, binding.openId], ['openapi', true, actor.appId, actor.ownerOpenId], JSON.stringify(binding));
    assert.equal((await api('config')).nativeSessionAvailable, true);
    console.log('PASS: real DSH plugin owns the disposable workbench, selected OpenAPI, reads the synthetic OS grant and does not require the CLI');

    const before = (await api(`tasks/${historicalId}`)).task;
    assert.equal(before.report.markdown, historicalReport.markdown);
    assert.equal(before.legacyFeishuSave.available, true);
    assert.ok(!trace().some(row => row.event === 'doc.create'), 'Opening history must not start a save');

    const library = await api('industry/library?refresh=true');
    assert.ok(library.companies.some(item => item.name === company && item.url === docURL(sourceId)), 'Workbench did not import the fixture company');
    const created = await api('briefings', 'POST', { companies: [company], dimensions: ['技术路线'], sources: ['合成资料'], requirements: '真实宿主离线验收', kind: 'daily' }, 202);
    const task = async () => (await api(`tasks/${created.id}`)).task;
    await until('native queued save attempted report readback', async () => {
      if (modelFailure) throw modelFailure;
      const current = await task();
      if (current.status === 'failed') throw new Error(`Native task failed: ${current.error}`);
      return trace().some(row => row.pid === host.pid && row.event === 'doc.fetch' && row.id === 'offlineDailyReport');
    }, host);
    assert.notEqual((await task()).publication.status, 'published');
    writeFileSync(join(dir, 'release-readback'), '');
    const complete = await until('real workbench finished the native report', async () => {
      if (modelFailure) throw modelFailure;
      const current = await task();
      if (current.status === 'failed') throw new Error(current.error);
      if (current.notification?.status === 'failed') throw new Error(current.notification.error);
      return current.status === 'ready' && current.publication.status === 'published' && current.notification?.status === 'sent' && current;
    }, host);
    assert.equal(sourceReads, 1);
    assert.equal(submissions, 1);
    assert.deepEqual([complete.nativeSession, complete.terminalMode, complete.cloudOnly, complete.report, complete.draft], [true, false, true, null, '']);
    assert.ok(complete.nativeSessionId);
    const session = await (await get(`${hostURL}/industry-research/session?taskId=${complete.id}`)).json();
    assert.equal(session.sessionId, complete.nativeSessionId);
    assert.equal(session.publicationUrl, docURL('offlineDailyReport'));
    assert.equal(complete.publication.url, session.publicationUrl);
    assert.equal(complete.publication.reportFolderToken, dailyFolder);
    const workspace = (await api('config')).nativeWorkspace;
    assert.ok(workspace.sessionIds.includes(complete.nativeSessionId));
    console.log('PASS: real Session Controller and workbench read the scoped source, accepted the queued save, and published only after independent OpenAPI report readback');

    const historical = await api(`tasks/${historicalId}/publish`, 'POST');
    assert.equal(historical.publication.url, docURL('offlineLegacyReport'));
    assert.equal(historical.publication.status, 'published');
    assert.deepEqual(historical.report, before.report);
    assert.deepEqual(await api(`tasks/${historicalId}/publish`, 'POST'), historical);
    const calls = trace().filter(row => row.pid === host.pid);
    for (const id of ['offlineDailyReport', 'offlineLegacyReport']) {
      const events = calls.filter(row => row.id === id).map(row => row.event);
      assert.equal(events.filter(event => event === 'doc.create').length, 1);
      assert.ok(events.indexOf('doc.readback') > events.indexOf('doc.create'));
    }
    assert.ok(calls.some(row => row.event === 'doc.readback' && row.id === sourceId));
    assert.ok(calls.some(row => row.event === 'drive.list'));
    assert.ok(!trace().some(row => ['blocked-fetch', 'blocked-socket', 'vendor-rejected'].includes(row.event)), 'Unexpected outbound request');
    assert.ok(!existsSync(join(env.DSH_HOME, 'cli-invoked')), 'Lark CLI tripwire was invoked');
    console.log('PASS: an existing local report remains intact and saves once after exact OpenAPI readback (repeat action is idempotent)');
  } catch (error) {
    if (keyringLog.trim()) console.error(keyringLog.trim());
    if (hostLog.trim()) console.error(hostLog.trim().replace(/([?&]token=)[^\s&]+/g, '$1[REDACTED]'));
    if (trace().length) console.error('Fixture events:', JSON.stringify(trace().slice(-30)));
    throw error;
  } finally {
    try {
      await stop(host, hostEnded);
      await close(model);
    } finally {
      try {
        if (seeded) {
          await grants.forget(actor);
          await assert.rejects(grants.getUserGrant(actor), { code: 'FEISHU_OPENAPI_REAUTHORIZE' });
          console.log('PASS: forgot the exact synthetic grant from the private OS keyring');
        }
      } finally {
        await stop(daemon, daemonEnded);
        process.off('SIGINT', onInt); process.off('SIGTERM', onTerm);
      }
    }
  }
}

async function run() {
  if (process.argv.includes('--help')) {
    console.log('Linux only: DSH_CLI_PATH=/path/to/@deepseek-ai/dsh/lib/bin.js node scripts/native-openapi-host-acceptance.mjs\nRequires Node >=22.13, local project dependencies, dbus-run-session, dbus-send, and gnome-keyring-daemon.');
    return;
  }
  if (process.platform !== 'linux') throw new Error('This offline acceptance requires Linux with an isolated D-Bus Secret Service; it will not access an existing keyring.');
  const [worker, dir] = process.argv.slice(2);
  if (worker === '--private-dbus-child') {
    assert.ok(process.env.DSH_OPENAPI_ACCEPTANCE_CHILD === dir && process.cwd() === dir &&
      basename(dir).startsWith('dsh-native-openapi-host-') && existsSync(join(dir, marker)) &&
      process.env.DSH_HOME === join(dir, 'dsh') && process.env.DBUS_SESSION_BUS_ADDRESS?.startsWith('unix:'), 'Private D-Bus child must be started by the launcher');
    return isolatedRun(dir, realCli());
  }
  assert.equal(process.argv.length, 2, 'Unknown arguments (see --help)');
  const cli = realCli();
  const temp = realpathSync(tmpdir());
  const home = mkdtempSync(join(temp, 'dsh-native-openapi-host-'));
  try {
    const env = { PATH: `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`, LANG: 'C.UTF-8', DSH_CLI_PATH: cli,
      DSH_OPENAPI_PACKAGE_ROOT: packageRoot, DSH_OPENAPI_ACCEPTANCE_CHILD: home, DSH_HOME: join(home, 'dsh'), HOME: join(home, 'home'), TMPDIR: join(home, 'tmp'),
      XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'), XDG_CACHE_HOME: join(home, 'cache'),
      XDG_STATE_HOME: join(home, 'state'), XDG_RUNTIME_DIR: join(home, 'runtime'), GNOME_KEYRING_CONTROL: join(home, 'keyring'),
      npm_config_offline: 'true', npm_config_store_dir: join(home, 'pnpm-store') };
    for (const path of [env.HOME, env.TMPDIR, env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.XDG_CACHE_HOME, env.XDG_STATE_HOME,
      env.XDG_RUNTIME_DIR, env.GNOME_KEYRING_CONTROL]) mkdirSync(path, { mode: 0o700 });
    writeFileSync(join(home, marker), '');
    // Start a fresh session bus; do not inherit the user's D-Bus address or any
    // other environment apart from the explicit, disposable values above.
    const child = spawn('dbus-run-session', ['--', process.execPath, script, '--private-dbus-child', home], { cwd: home, env, stdio: 'inherit', detached: true });
    const forward = signal => { if (child.pid) { try { process.kill(-child.pid, signal); } catch (error) { if (error.code !== 'ESRCH') throw error; } } };
    const onInt = () => forward('SIGINT'), onTerm = () => forward('SIGTERM');
    process.on('SIGINT', onInt); process.on('SIGTERM', onTerm);
    try {
      const result = await childResult(child);
      if (result.status !== 0) process.exitCode = result.status || 1;
    } finally { process.off('SIGINT', onInt); process.off('SIGTERM', onTerm); }
  } finally {
    assert.equal(dirname(home), temp);
    assert.ok(basename(home).startsWith('dsh-native-openapi-host-'));
    rmSync(home, { recursive: true, force: true });
  }
}

try { await run(); }
catch (error) { console.error(error); process.exitCode = 1; }
