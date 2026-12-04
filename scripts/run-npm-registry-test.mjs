import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { npmCommand } from './npm-command.mjs';

const root = resolve('artifacts/npm-test');
const packages = JSON.parse(readFileSync(resolve(root, 'packages.json'), 'utf8'));
const name = process.env.DSH_NPM_PACKAGE_NAME;
assert.deepEqual(packages.map(item => item.version), ['0.13.52-beta.1', '0.13.52-beta.2']);
assert.ok(packages.every(item => item.name === name && basename(item.file) === item.file));
for (const item of packages) {
  const file = resolve(root, item.file);
  const integrity = 'sha512-' + createHash('sha512').update(readFileSync(file)).digest('base64');
  assert.equal(integrity, item.integrity);
}
function npm(args) {
  const { command, args: argv } = npmCommand(args);
  execFileSync(command, argv, { stdio: 'inherit', timeout: 180_000, windowsHide: true });
}
if (process.argv[2] === 'verify') {
  for (const item of packages) {
    const temp = mkdtempSync(resolve(tmpdir(), 'dsh-npm-verify-'));
    try {
      npm(['install', '--prefix', temp, '--ignore-scripts', '--offline', '--no-audit', '--no-fund', resolve(root, item.file)]);
      const installed = resolve(temp, 'node_modules', item.name);
      const manifest = JSON.parse(readFileSync(resolve(installed, 'package.json'), 'utf8'));
      assert.equal(manifest.name, item.name);
      assert.equal(manifest.version, item.version);
      assert.notEqual(manifest.private, true);
      assert.ok(readFileSync(resolve(installed, manifest.dsh.bundle.patch), 'utf8').includes(`name: '${item.name}'`));
      execFileSync(process.execPath, [resolve('scripts/plugin-acceptance.mjs'), '--package-root', installed], { stdio: 'inherit', timeout: 180_000 });
    } finally {
      rmSync(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    }
  }
} else {
  assert.equal(process.argv[2], 'publish');
  async function visible(item) {
    const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(item.name)}/${item.version}`, { cache: 'no-store', signal: AbortSignal.timeout(15_000) });
    if (response.status === 404 || response.status === 202) return false;
    assert.ok(response.ok, `npm registry returned HTTP ${response.status}`);
    const published = await response.json();
    assert.equal(published.name, item.name);
    assert.equal(published.version, item.version);
    assert.equal(published.dist?.integrity, item.integrity);
    return true;
  }
  for (const item of packages) {
    if (!await visible(item)) {
      npm(['publish', resolve(root, item.file), '--access', 'public', '--tag', 'dsh-test', '--ignore-scripts', '--registry', 'https://registry.npmjs.org/']);
      const deadline = Date.now() + 12 * 60_000;
      while (!await visible(item)) {
        assert.ok(Date.now() < deadline, `${item.version} still pending in registry`);
        await delay(10_000);
      }
    }
    console.log(`Verified public registry integrity: ${item.name}@${item.version}`);
  }
}
