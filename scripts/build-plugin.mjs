import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, renameSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { npmCommand } from './npm-command.mjs';
import { createDesktopZip } from './desktop-archive.mjs';
import { installationManifest, npmInstallationManifest } from './plugin-manifest.mjs';
const root = fileURLToPath(new URL('..', import.meta.url));
function run(args) {
  const invocation = npmCommand(args);
  const r = spawnSync(invocation.command, invocation.args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['inherit', 'pipe', 'inherit'] });
  if (r.error || r.status !== 0) throw r.error ?? new Error(`npm ${args[0]} 失败`);
  return r.stdout;
}
process.stdout.write(run(['run', 'build']));
const stage = resolve(root, 'artifacts/package-stage');
rmSync(stage, { recursive: true, force: true }); mkdirSync(stage, { recursive: true });
try {
  for (const path of ['server', 'plugin', 'dist', 'scripts/prepare-pty.mjs', 'scripts/terminal-turn-notify.mjs', 'scripts/repair-legacy-schedule-reference.mjs']) cpSync(resolve(root, path), resolve(stage, path), { recursive: true });
  cpSync(resolve(root, 'docs'), resolve(stage, 'docs'), { recursive: true, filter: path => !path.includes('/screenshots') });
  cpSync(resolve(root, 'docs/plugin-install.md'), resolve(stage, 'README.md'));
  const source = JSON.parse(readFileSync(resolve(root, 'package.json')));
  const manifest = installationManifest(source);
  writeFileSync(resolve(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  // Copy the complete production dependency tree, including nested versions.
  function copyDependency(name, parentRoot, parentTarget = stage) {
    const req = createRequire(resolve(parentRoot, 'package.json'));
    let packageRoot;
    try { packageRoot = dirname(req.resolve(`${name}/package.json`)); } catch {
      packageRoot = dirname(req.resolve(name));
      while (!existsSync(resolve(packageRoot, 'package.json')) || JSON.parse(readFileSync(resolve(packageRoot, 'package.json'))).name !== name) {
        const parent = dirname(packageRoot); if (parent === packageRoot) throw new Error(`无法定位依赖 ${name}`); packageRoot = parent;
      }
    }
    const info = JSON.parse(readFileSync(resolve(packageRoot, 'package.json')));
    const globalTarget = resolve(stage, 'node_modules', name);
    let target = globalTarget;
    if (existsSync(resolve(target, 'package.json'))) {
      if (JSON.parse(readFileSync(resolve(target, 'package.json'))).version === info.version) return;
      target = resolve(parentTarget, 'node_modules', name);
      if (existsSync(resolve(target, 'package.json')) && JSON.parse(readFileSync(resolve(target, 'package.json'))).version === info.version) return;
    }
    cpSync(packageRoot, target, { recursive: true, filter: path => path !== resolve(packageRoot, 'node_modules') });
    for (const child of Object.keys(info.dependencies ?? {})) copyDependency(child, packageRoot, target);
  }
  for (const name of manifest.bundledDependencies) copyDependency(name, root);
  const result = JSON.parse(run(['pack', stage, '--json', '--pack-destination', resolve(root, 'artifacts')]));
  const packed = result[0];
  const archive = resolve(root, 'artifacts', packed.filename);
  const files = packed.files.map(file => file.path);
  for (const required of ['dist/index.html', 'plugin/index.mjs', 'plugin/payload.mjs', 'plugin/update-slots.mjs', 'node_modules/node-pty/lib/index.js', 'node_modules/express/index.js']) if (!files.includes(required)) throw new Error(`安装包缺少 ${required}`);
  for (const platform of ['win32-x64', 'win32-arm64', 'darwin-x64', 'darwin-arm64']) {
    const native = platform.startsWith('win32') ? 'conpty.node' : 'pty.node';
    if (!files.includes(`node_modules/node-pty/prebuilds/${platform}/${native}`)) throw new Error(`缺少 ${platform} 原生终端文件`);
  }
  if (files.some(path => path.length > 180)) throw new Error('依赖路径过深，可能超出 Windows 解压限制');
  if (files.some(path => /(^|\/)(\.env|research\.sqlite|\.runtime\.lock|ai-settings\.private\.json|\.ai-settings\.key)(\/|$)/.test(path) || path.startsWith('data/'))) throw new Error('安装包包含本机配置或业务数据');
  const sha256 = createHash('sha256').update(readFileSync(archive)).digest('hex');
  writeFileSync(`${archive}.sha256`, `${sha256}  ${packed.filename}\n`);
  const directory = `${manifest.name}-${manifest.version}`;
  const directoryPath = resolve(root, 'artifacts', directory);
  rmSync(directoryPath, { recursive: true, force: true }); mkdirSync(directoryPath, { recursive: true });
  cpSync(stage, directoryPath, { recursive: true });
  const zipFilename = `${directory}-desktop.zip`;
  createDesktopZip(directoryPath, resolve(root, 'artifacts', zipFilename));
  const zipSha256 = createHash('sha256').update(readFileSync(resolve(root, 'artifacts', zipFilename))).digest('hex');
  writeFileSync(resolve(root, 'artifacts', `${zipFilename}.sha256`), `${zipSha256}  ${zipFilename}\n`);
  // Keep the legacy Git artifact byte-for-byte independent from the scoped npm artifact.
  const npmManifest = npmInstallationManifest(source);
  writeFileSync(resolve(stage, 'package.json'), JSON.stringify(npmManifest, null, 2) + '\n');
  writeFileSync(resolve(stage, 'plugin/cordis.patch.yml'), `- insert:\n    - id: dsh-industry-research\n      name: '${npmManifest.name}'\n`);
  const client = readFileSync(resolve(stage, 'plugin/client.js'), 'utf8');
  if (!client.startsWith("window.__ModuleLoader__.load({\n  id: 'dsh-industry-research',") &&
      !client.startsWith("window.__ModuleLoader__.load({\r\n  id: 'dsh-industry-research',")) throw new Error('Unexpected client module identity');
  writeFileSync(resolve(stage, 'plugin/client.js'), client.replace("id: 'dsh-industry-research',", `id: '${npmManifest.name}',`));
  const npmPacked = JSON.parse(run(['pack', stage, '--json', '--pack-destination', resolve(root, 'artifacts')]))[0];
  // GitHub normalizes punctuation in uploaded asset names; use an explicit safe name.
  const npmFilename = `dsh-industry-research-${npmManifest.version}-npm.tgz`;
  renameSync(resolve(root, 'artifacts', npmPacked.filename), resolve(root, 'artifacts', npmFilename));
  const npmSha256 = createHash('sha256').update(readFileSync(resolve(root, 'artifacts', npmFilename))).digest('hex');
  writeFileSync(resolve(root, 'artifacts', `${npmFilename}.sha256`), `${npmSha256}  ${npmFilename}\n`);
  const npm = { name: npmManifest.name, version: npmManifest.version, filename: npmFilename,
    size: npmPacked.size, sha256: npmSha256, integrity: npmPacked.integrity };
  writeFileSync(resolve(root, 'artifacts', 'desktop-install-path.txt'), `${directoryPath}\n`);
  writeFileSync(resolve(root, 'artifacts/plugin-release.json'), JSON.stringify({ name: manifest.name, version: manifest.version, filename: packed.filename, size: packed.size, sha256, npm, bundled: packed.bundled, sourceCommit: spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim(), prdRevision: 4896, prdSnapshot: 'docs/prd-baseline-2026-11-16-revision-4896.md', prdUrl: 'https://zcnnosk3k1j9.feishu.cn/wiki/DClUwzIndiJ5i3kFWgmcECkQnYc', analysisPrdRevision: 449, targets: ['win32-x64', 'win32-arm64', 'darwin-x64', 'darwin-arm64'], directory, zipFilename, zipSha256 }, null, 2));
  console.log(`桌面弹窗填写：${directoryPath}\n桌面解压包：${zipFilename}\n安装包：${archive}\nSHA256：${sha256}`);
} finally { rmSync(stage, { recursive: true, force: true }); }
