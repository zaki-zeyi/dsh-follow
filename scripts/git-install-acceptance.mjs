import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('..', import.meta.url));
const option = name => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
const pnpm = option('--pnpm-cli') ?? process.env.DSH_PNPM_CLI;
if (!pnpm) throw new Error('请用 --pnpm-cli 指定 DSH 实际使用的 pnpm.mjs 路径');
const revision = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
if (revision.status !== 0) throw new Error('本地 Git 验收需要已提交的源码');
const sourceManifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const expectedName = option('--expected-name') ?? sourceManifest.name;
const source = option('--source') ?? 'https://github.com/zaki-zeyi/dsh-follow.git#release';
const directory = mkdtempSync(resolve(tmpdir(), 'dsh-research-git-install-'));
function run(command, args, extra = {}) { const result = spawnSync(command, args, { cwd: directory, stdio: 'inherit', ...extra }); if (result.error || result.status !== 0) throw result.error ?? new Error(`Git安装验收失败：${result.status}`); }
try {
  writeFileSync(resolve(directory, 'package.json'), JSON.stringify({ name: 'dsh-github-install-test', private: true, dependencies: {} }));
  // Match the desktop profile's linker policy; do not approve scripts or reuse its package store.
  writeFileSync(resolve(directory, 'pnpm-workspace.yaml'), 'packages:\n  - .\nnodeLinker: hoisted\nautoInstallPeers: false\n');
  run(process.execPath, [pnpm, 'add', source, '--ignore-scripts', '--store-dir', resolve(directory, 'store')]);
  const installed = resolve(directory, 'node_modules', expectedName);
  const manifest = JSON.parse(readFileSync(resolve(installed, 'package.json')));
  assert.equal(manifest.name, expectedName);
  assert.equal(manifest.version, option('--expected-version') ?? sourceManifest.version, 'GitHub install must match the release version');
  assert.equal(readFileSync(resolve(installed, 'dist/index.html'), 'utf8').includes('/assets/index-'), true);
  // 安装分支为了可合并而保留源码目录，安装包必须以 files 为准，不能把开发脚本装进用户环境。
  assert.equal(existsSync(resolve(installed, 'scripts/publish-git-plugin.mjs')), false, 'Git 安装包不得包含发布脚本');
  assert.equal(existsSync(resolve(installed, 'scripts/build-plugin.mjs')), false, 'Git 安装包不得包含构建脚本');
  assert.equal(existsSync(resolve(installed, 'tests')), false, 'Git 安装包不得包含测试目录');
  assert.equal(existsSync(resolve(installed, '.github')), false, 'Git 安装包不得包含工作流');
  assert.equal(existsSync(resolve(installed, 'scripts/prepare-pty.mjs')), true, 'Git 安装包必须包含运行期脚本');
  const checks = [resolve(root, 'scripts/plugin-acceptance.mjs'), '--package-root', installed];
  if (process.argv.includes('--without-legacy-pty')) checks.push('--without-legacy-pty');
  run(process.execPath, checks);
  const desktop = option('--desktop-runtime');
  if (desktop) run(desktop, ['--expose-internals', ...checks], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
  console.log('PASS: 冷缓存 Git 依赖安装、预构建页面与运行时验收通过；未添加 allowBuilds 或降低宿主策略');
} finally {
  try {
    rmSync(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  } catch (error) {
    // Windows may still hold pnpm's store briefly after the child process exits.
    // The installation checks above have already passed; cleanup is best effort on CI.
    if (process.platform !== 'win32' || !['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(error.code)) throw error;
    console.warn(`Temporary install directory could not be removed: ${directory} (${error.code})`);
  }
}
