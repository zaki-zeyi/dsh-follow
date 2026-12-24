import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { npmCommand } from './npm-command.mjs';
import { npmPackageName } from './npm-package-name.mjs';
import { npmReadme } from './npm-readme.mjs';
import { newerVersion } from './release-validation.mjs';

const artifacts = resolve('artifacts/npm-bundle');
const { name, version, tag, file, integrity, sourceVersion, sourceCommit } = JSON.parse(
  readFileSync(resolve(artifacts, 'package-release.json'), 'utf8'));
assert.equal(name, npmPackageName(process.env.DSH_NPM_PACKAGE_NAME));
assert.equal(basename(file), file);
assert.ok((version === sourceVersion && tag === 'latest') ||
  (/^(.*)-beta\.[1-9]\d*$/.exec(version)?.[1] === sourceVersion && tag === 'beta'));
const tarball = resolve(artifacts, file);
assert.equal('sha512-' + createHash('sha512').update(readFileSync(tarball)).digest('base64'), integrity);

function npm(args) {
  const { command, args: argv } = npmCommand(args);
  execFileSync(command, argv, { stdio: 'inherit', timeout: 180_000, windowsHide: true });
}

if (process.argv[2] === 'verify') {
  const temp = mkdtempSync(resolve(tmpdir(), 'dsh-npm-verify-'));
  try {
    npm(['install', '--prefix', temp, '--ignore-scripts', '--offline', '--no-audit', '--no-fund', tarball]);
    const installed = resolve(temp, 'node_modules', name);
    const requireInstalled = createRequire(resolve(temp, 'package.json'));
    const manifest = requireInstalled(name + '/package.json');
    assert.equal(manifest.name, name);
    assert.equal(manifest.version, version);
    assert.equal(readFileSync(resolve(installed, 'README.md'), 'utf8').replaceAll('\r\n', '\n'),
      npmReadme(installed, sourceVersion, sourceCommit, name).replaceAll('\r\n', '\n'), 'Installed npm README does not match the release');
    assert.equal(manifest.publishConfig.tag, tag);
    assert.notEqual(manifest.private, true);
    assert.ok(readFileSync(resolve(installed, manifest.dsh.bundle.patch), 'utf8').includes(`name: '${name}'`));
    const client = readFileSync(requireInstalled.resolve(name + '/client'), 'utf8');
    assert.ok(client.split(/\r?\n/).includes(`  id: '${name}',`), 'The client must register the installed npm package ID');
    // Manual verification also accepts immutable releases with their original display names.
    const titles = ['zh', 'en'].map(locale => requireInstalled(name + '/locale/' + locale + '.json').meta.title);
    if (!newerVersion('0.13.212', sourceVersion)) {
      assert.deepEqual(titles, [name, name]);
      assert.equal(manifest.icon, './plugin/icon.svg');
      const icon = readFileSync(resolve(installed, manifest.icon), 'utf8');
      assert.ok(Buffer.byteLength(icon) <= 256 * 1024 && icon.startsWith('<svg ') && icon.includes('data:image/png;base64,'),
        'Missing or invalid DSH plugin icon');
    } else {
      assert.deepEqual(titles, newerVersion('0.13.68', sourceVersion)
        ? ['信息追踪平台', 'Information tracking platform'] : ['资讯追踪平台', 'News tracking platform']);
    }
    execFileSync(process.execPath, [resolve('scripts/plugin-acceptance.mjs'), '--package-root', installed],
      { stdio: 'inherit', timeout: 180_000, windowsHide: true });
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  }
} else {
  assert.equal(process.argv[2], 'publish');
  const registry = 'https://registry.npmjs.org/';
  const url = registry + encodeURIComponent(name) + '/';
  const request = suffix => fetch(url + suffix, { cache: 'no-store', signal: AbortSignal.timeout(20_000) });
  async function visible() {
    const result = await request(version);
    if (result.status === 404 || result.status === 202) return false;
    assert.ok(result.ok, `npm registry returned HTTP ${result.status}`);
    const published = await result.json();
    assert.equal(published.name, name);
    assert.equal(published.version, version);
    assert.equal(published.dist?.integrity, integrity, 'The existing npm version has a different artifact');
    return true;
  }
  if (!await visible()) {
    if (tag === 'latest') {
      const result = await fetch(registry + '-/package/' + encodeURIComponent(name) + '/dist-tags',
        { cache: 'no-store', signal: AbortSignal.timeout(20_000) });
      assert.ok(result.ok || result.status === 404, `npm dist-tags returned HTTP ${result.status}`);
      const latest = result.ok ? (await result.json()).latest : undefined;
      assert.ok(!latest || !newerVersion(latest.split('-')[0], version), `Refusing to move latest back from ${latest}`);
    }
    npm(['publish', tarball, '--access', 'public', '--tag', tag, '--ignore-scripts', '--registry', registry]);
    const deadline = Date.now() + 15 * 60_000;
    while (!await visible()) {
      assert.ok(Date.now() < deadline, `${name}@${version} is still processing on npm`);
      await delay(10_000);
    }
  }
  console.log(`Verified registry integrity for ${name}@${version}`);
}
