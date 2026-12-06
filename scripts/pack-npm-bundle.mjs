import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { npmCommand } from './npm-command.mjs';
import { verifyRelease } from './release-validation.mjs';
import { keyringBinaryPath, keyringTargets } from './stage-feishu-keyring.mjs';

const name = process.env.DSH_NPM_PACKAGE_NAME;
assert.match(name ?? '', /^@[a-z0-9][a-z0-9._~-]*\/[a-z0-9][a-z0-9._~-]*$/);
assert.ok(name.length <= 214, 'The npm name exceeds the DSH installer limit');

const base = resolve('artifacts/npm-base');
const output = resolve('artifacts/npm-bundle');
const release = JSON.parse(readFileSync(resolve(base, 'github-release.json'), 'utf8'));
const source = verifyRelease(release, readFileSync(resolve(base, 'update-manifest.json')));
const archive = resolve(base, source.archiveName);
const bytes = readFileSync(archive);
assert.equal(bytes.length, source.archiveSize);
assert.equal(createHash('sha256').update(bytes).digest('hex'), source.archiveSha256);

const version = process.env.NPM_VERSION?.trim() || source.version;
const beta = /^(.*)-beta\.[1-9]\d*$/.exec(version);
assert.ok(version === source.version || beta?.[1] === source.version,
  'npm version must equal the verified source version or append -beta.N');
const tag = beta ? 'beta' : 'latest';

mkdirSync(output, { recursive: true });
const stage = mkdtempSync(resolve(tmpdir(), 'dsh-npm-stage-'));
try {
  execFileSync('tar', ['-xzf', archive, '-C', stage], { stdio: 'inherit' });
  const dir = resolve(stage, 'package');
  const manifestPath = resolve(dir, 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.name, source.name);
  assert.equal(manifest.version, source.version);
  assert.equal(manifest.dsh?.bundle?.patch, './plugin/cordis.patch.yml');

  delete manifest.private;
  manifest.name = name;
  manifest.version = version;
  manifest.repository = { type: 'git', url: 'git+https://github.com/zaki-zeyi/dsh-industry-research.git' };
  manifest.publishConfig = { access: 'public', registry: 'https://registry.npmjs.org/', tag };
  // Older verified GitHub archives did not package shared display metadata yet.
  if (!manifest.exports['./locale/*.json']) {
    manifest.exports['./locale/*.json'] = './locale/*.json';
    manifest.files.push('locale/*.json');
    cpSync(resolve('locale'), resolve(dir, 'locale'), { recursive: true });
  }
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  const readme = readFileSync(resolve('packaging/npm/README.md'), 'utf8');
  writeFileSync(resolve(dir, 'README.md'), readme.replaceAll('{{PACKAGE_NAME}}', name));

  const patchPath = resolve(dir, manifest.dsh.bundle.patch);
  const patch = readFileSync(patchPath, 'utf8');
  const oldModule = /^( +name: )dsh-industry-research$/m;
  assert.match(patch, oldModule);
  writeFileSync(patchPath, patch.replace(oldModule, `$1'${name}'`));
  const clientPath = resolve(dir, 'plugin/client.js');
  const client = readFileSync(clientPath, 'utf8');
  const oldId = /^  id: 'dsh-industry-research',/m;
  assert.match(client, oldId);
  writeFileSync(clientPath, client.replace(oldId, `  id: '${name}',`));

  const npm = npmCommand(['pack', dir, '--json', '--ignore-scripts', '--pack-destination', output]);
  const [pack] = JSON.parse(execFileSync(npm.command, npm.args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }));
  assert.equal(pack.name, name);
  assert.equal(pack.version, version);
  const files = new Set(pack.files.map(file => file.path));
  for (const file of ['README.md', 'locale/en.json', 'locale/zh.json', 'plugin/cordis.patch.yml',
    'plugin/client.js', 'dist/index.html', 'node_modules/node-pty/lib/index.js']) {
    assert.ok(files.has(file), `Missing ${file} in npm package`);
  }
  if (manifest.dependencies?.['@napi-rs/keyring']) {
    for (const target of keyringTargets) assert.ok(files.has(keyringBinaryPath(target)), `Missing ${target} keyring binary in npm package`);
  }
  const published = { name, version, tag, file: pack.filename, integrity: pack.integrity,
    sourceVersion: source.version, sourceCommit: source.sourceCommit };
  writeFileSync(resolve(output, 'package-release.json'), JSON.stringify(published, null, 2) + '\n');
  console.log(`Packed ${name}@${version} for ${tag} from v${source.version} (${source.sourceCommit})`);
} finally {
  rmSync(stage, { recursive: true, force: true, maxRetries: 4 });
}
