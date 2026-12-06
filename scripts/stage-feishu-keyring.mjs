import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';

export const keyringTargets = ['darwin-arm64', 'darwin-x64', 'win32-arm64-msvc', 'win32-x64-msvc',
  'linux-arm64-gnu', 'linux-x64-gnu', 'linux-arm64-musl', 'linux-x64-musl'];
export const keyringBinaryPath = target => `node_modules/@napi-rs/keyring-${target}/keyring.${target}.node`;

// npm ci installs only the current machine's optional binary. The same ZIP
// and TGZ are used on all supported platforms, so fetch the other published,
// lockfile-pinned binaries without running install scripts or loading them.
export function stageFeishuKeyring(root, stage, npmRun) {
  const lock = JSON.parse(readFileSync(resolve(root, 'package-lock.json'), 'utf8')).packages;
  const driver = lock['node_modules/@napi-rs/keyring'];
  const tmp = resolve(tmpdir());
  const downloads = mkdtempSync(resolve(tmp, 'research-keyring-bundle-'));
  try {
    for (const target of keyringTargets) {
      const name = `@napi-rs/keyring-${target}`;
      const expected = driver?.optionalDependencies?.[name], pin = lock[`node_modules/${name}`];
      if (!expected || !pin || pin.version !== expected || !/^sha512-[A-Za-z0-9+/=]+$/.test(pin.integrity)) {
        throw new Error(`缺少已锁定的系统凭据驱动：${name}`);
      }
      const [archive] = JSON.parse(npmRun(['pack', `${name}@${expected}`, '--ignore-scripts', '--json', '--pack-destination', downloads]));
      if (typeof archive?.filename !== 'string' || basename(archive.filename) !== archive.filename) throw new Error(`凭据驱动下载路径无效：${name}`);
      const path = resolve(downloads, archive.filename);
      const hash = createHash('sha512').update(readFileSync(path)).digest('base64');
      if (`sha512-${hash}` !== pin.integrity) throw new Error(`系统凭据驱动校验失败：${name}`);
      const allowed = new Set(['package/package.json', 'package/README.md', 'package/LICENSE', 'package/LICENSE.md',
        'package/LICENSE.third-party.md', `package/keyring.${target}.node`]);
      const listing = spawnSync('tar', ['-tzf', path], { encoding: 'utf8', windowsHide: true });
      if (listing.status !== 0 || listing.stdout.trim().split(/\r?\n/).some(file => !allowed.has(file))) {
        throw new Error(`系统凭据驱动归档无效：${name}`);
      }
      const out = resolve(stage, 'node_modules', name);
      mkdirSync(out, { recursive: true });
      const extracted = spawnSync('tar', ['-xzf', path, '-C', out, '--strip-components=1'], { windowsHide: true });
      if (extracted.status !== 0) throw new Error(`无法展开系统凭据驱动：${name}`);
      const manifest = JSON.parse(readFileSync(resolve(out, 'package.json'), 'utf8'));
      if (manifest.name !== name || manifest.version !== expected) throw new Error(`系统凭据驱动版本不一致：${name}`);
    }
  } finally {
    if (dirname(downloads) === tmp && basename(downloads).startsWith('research-keyring-bundle-')) rmSync(downloads, { recursive: true, force: true });
  }
}
