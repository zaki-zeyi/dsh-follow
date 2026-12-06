import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
const i = process.argv.indexOf('--profile');
const profile = i < 0 ? 'industry-research' : process.argv[i + 1];
if (!/^[a-zA-Z0-9_-]+$/.test(profile ?? '')) throw new Error('profile 无效');
const rootIndex = process.argv.indexOf('--package-root');
const packageRoot = rootIndex >= 0 ? resolve(process.argv[rootIndex + 1]) : resolve(process.env.DSH_HOME ?? resolve(homedir(), '.dsh'), 'profiles', profile, 'node_modules/dsh-industry-research');
const requireInstalled = createRequire(resolve(packageRoot, 'package.json'));
const manifest = requireInstalled('./package.json');
const withoutLegacyPty = process.argv.includes('--without-legacy-pty');
if (withoutLegacyPty) {
  assert.equal(process.platform, 'linux', '无 PTY 安装验收仅适用于 Linux，不能跳过桌面 PTY 验收');
  const ptyRoot = dirname(requireInstalled.resolve('node-pty/package.json'));
  for (const base of [ptyRoot, resolve(ptyRoot, 'lib')]) {
    for (const path of ['build/Release', 'build/Debug', `prebuilds/linux-${process.arch}`]) {
      assert.ok(!existsSync(resolve(base, path, 'pty.node')), 'Linux 验收必须使用未内置 Linux PTY 的正式发布产物');
    }
  }
}
for (const hook of ['preinstall', 'install', 'postinstall', 'prepare', 'prepack', 'postpack', 'prepublish', 'publish']) assert.ok(!manifest.scripts?.[hook], `插件不应执行安装生命周期脚本：${hook}`);
assert.ok(manifest.dsh?.bundle?.patch); assert.ok(manifest.dsh?.client);
if (manifest.dependencies?.['@napi-rs/keyring']) {
  assert.equal(typeof requireInstalled('@napi-rs/keyring').AsyncEntry, 'function', '安装包缺少本平台系统凭据驱动');
  // Only hosted, disposable Windows/macOS runners touch a desktop key store.
  // A fresh entry/provider and synthetic data exercise the installed binding.
  if (process.env.GITHUB_ACTIONS === 'true' && ['darwin', 'win32'].includes(process.platform)) {
    const { createFeishuOsCredentials } = await import(pathToFileURL(resolve(packageRoot, 'server/feishu-os-credentials.mjs')));
    const namespace = randomBytes(32).toString('hex');
    const first = createFeishuOsCredentials(namespace), second = createFeishuOsCredentials(namespace);
    const key = 'synthetic-hosted-feishu-keyring-probe';
    const synthetic = { kind: key, testPayload: 'synthetic-data.'.repeat(38) };
    try {
      await first.modify(key, previous => { assert.equal(previous, undefined); return synthetic; });
      await second.modify(key, previous => { assert.deepEqual(previous, synthetic); });
    } finally { await first.modify(key, previous => previous ? null : undefined); }
    await second.modify(key, previous => { assert.equal(previous, undefined); });
    console.log('PASS：已安装的系统凭据提供者写入、重开读回和删除合成验收记录');
  }
}
if (manifest.dependencies?.qrcode) {
  const image = await requireInstalled('qrcode').toBuffer('https://open.feishu.cn/');
  assert.deepEqual(image.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), '安装包无法在本地生成二维码');
}
const { connectRuntime } = await import(pathToFileURL(resolve(packageRoot, 'plugin/index.mjs')));
const dataDir = mkdtempSync(resolve(tmpdir(), 'installed-dsh-research-'));
let runtime;
try {
  runtime = await connectRuntime({ dataDir, port: 0, mode: 'demo' });
  assert.equal(runtime.owned, true);
  const page = await fetch(runtime.url); assert.equal(page.status, 200); assert.match(await page.text(), /\/assets\/index-/);
  const config = await (await fetch(`${runtime.url}/api/config`)).json(); assert.equal(config.terminalPermissions.sandbox, 'danger-full-access');
  const borrowed = await connectRuntime({ dataDir, port: Number(new URL(runtime.url).port) });
  assert.equal(borrowed.owned, false); await borrowed.close();
  const denied = await fetch(`${runtime.url}/api/tasks`, { method: 'POST', headers: { Origin: 'https://example.com', 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(denied.status, 403);
  assert.equal(typeof requireInstalled('@larksuiteoapi/node-sdk').registerApp, 'function', '发布包缺少官方应用注册 SDK');
  if (withoutLegacyPty) {
    // Only explicit legacy terminal use may fail; the workbench must stay healthy.
    assert.throws(() => runtime.service.terminals.create({ id: 'legacy-probe' }), { status: 503, message: /旧版交互终端不可用/ });
    assert.equal(runtime.service.store.terminalList().length, 0);
    assert.equal((await (await fetch(`${runtime.url}/api/health`)).json()).ready, true);
  } else {
    // Exercise the installed native dependency without starting a paid model call.
    const { loadLegacyPty } = await import(pathToFileURL(resolve(packageRoot, 'server/terminal.mjs')));
    const pty = loadLegacyPty();
    await new Promise((done, reject) => {
      let output = '';
      const executable = process.platform === 'win32' ? (process.env.ComSpec ?? 'C:/Windows/System32/cmd.exe') : process.execPath;
      const commandArgs = process.platform === 'win32' ? ['/d', '/c', 'echo PLUGIN_PTY_OK'] : [...(process.versions.electron ? ['--expose-internals'] : []), '-e', 'process.stdout.write("PLUGIN_PTY_OK"); setTimeout(() => process.exit(0), 500)'];
      const proc = pty.spawn(executable, commandArgs, { cols: 80, rows: 24, cwd: dataDir, env: process.env });
      const timer = setTimeout(() => { proc.kill(); reject(new Error('安装包 PTY 验收超时')); }, 5000);
      proc.onData(data => { output += data; });
      proc.onExit(() => { clearTimeout(timer); try { assert.match(output, /PLUGIN_PTY_OK/); done(); } catch (e) { reject(e); } });
    });
  }
  console.log(`PASS: 已安装 dsh-industry-research ${manifest.version}；页面、服务复用、权限、来源限制、${withoutLegacyPty ? '无旧版 PTY 时可运行演示且旧终端明确拒绝' : '原生 PTY'}均通过`);
} finally { await runtime?.close(); rmSync(dataDir, { recursive: true, force: true }); }
// node-pty may retain a Windows worker MessagePort after its child exits.
// All assertions, runtime shutdown and cleanup have completed at this point.
// Explicitly finish this command-line acceptance process; thrown failures above
// still exit non-zero and cannot reach this line.
process.exit(0);
