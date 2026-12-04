import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { npmCommand } from './npm-command.mjs';

const name = process.env.DSH_NPM_PACKAGE_NAME;
assert.match(name ?? '', /^@[a-z0-9][a-z0-9._~-]*\/[a-z0-9][a-z0-9._~-]*$/);
const base = resolve('artifacts/npm-test-base');
const out = resolve('artifacts/npm-test');
const release = JSON.parse(readFileSync(resolve(base, 'plugin-release.json'), 'utf8'));
assert.equal(release.name, 'dsh-industry-research');
assert.equal(release.version, '0.13.51');
assert.equal(release.filename, 'dsh-industry-research-0.13.51.tgz');
const archive = resolve(base, release.filename);
assert.equal(createHash('sha256').update(readFileSync(archive)).digest('hex'), release.sha256);

mkdirSync(out, { recursive: true });
const stage = mkdtempSync(resolve(tmpdir(), 'dsh-npm-stage-'));
try {
  execFileSync('tar', ['-xzf', archive, '-C', stage], { stdio: 'inherit' });
  const dir = resolve(stage, 'package');
  const manifestPath = resolve(dir, 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.name, release.name);
  assert.equal(manifest.version, release.version);
  assert.equal(manifest.dsh.bundle.patch, './plugin/cordis.patch.yml');
  delete manifest.private;
  manifest.name = name;
  manifest.repository = { type: 'git', url: 'git+https://github.com/zaki-zeyi/dsh-industry-research.git' };
  manifest.publishConfig = { access: 'public', registry: 'https://registry.npmjs.org/' };

  const patchPath = resolve(dir, 'plugin/cordis.patch.yml');
  const patch = readFileSync(patchPath, 'utf8');
  assert.match(patch, /^\s+name: dsh-industry-research\s*$/m);
  writeFileSync(patchPath, patch.replace(/^( +name: )dsh-industry-research$/m, `$1'${name}'`));
  const clientPath = resolve(dir, 'plugin/client.js');
  const client = readFileSync(clientPath, 'utf8');
  assert.match(client, /^  id: 'dsh-industry-research',/m);
  writeFileSync(clientPath, client.replace(/^  id: 'dsh-industry-research',/m, `  id: '${name}',`));

  const packages = [];
  for (const version of ['0.13.52-beta.1', '0.13.52-beta.2']) {
    manifest.version = version;
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    const npm = npmCommand(['pack', dir, '--json', '--ignore-scripts', '--pack-destination', out]);
    const [packed] = JSON.parse(execFileSync(npm.command, npm.args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }));
    assert.equal(packed.name, name);
    assert.equal(packed.version, version);
    for (const path of ['plugin/cordis.patch.yml', 'plugin/client.js', 'dist/index.html', 'node_modules/node-pty/lib/index.js']) {
      assert.ok(packed.files.some(file => file.path === path), `Missing ${path}`);
    }
    packages.push({ name, version, file: packed.filename, integrity: packed.integrity });
    console.log(`Packed ${name}@${version}`);
  }
  writeFileSync(resolve(out, 'packages.json'), JSON.stringify(packages, null, 2));
} finally {
  rmSync(stage, { recursive: true, force: true, maxRetries: 4 });
}
