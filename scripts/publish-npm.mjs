import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve, basename } from 'node:path';
import { spawnSync } from 'node:child_process';
import { npmCommand } from './npm-command.mjs';
import { npmPackageName } from '../plugin/update-release.mjs';

// Publish the exact artifact tested by Windows/macOS CI; reruns verify rather than overwrite.
const release = JSON.parse(readFileSync('artifacts/plugin-release.json', 'utf8'));
const source = JSON.parse(readFileSync('package.json', 'utf8'));
const artifact = release.npm;
assert.equal(release.version, source.version);
assert.equal(artifact?.name, npmPackageName);
assert.equal(artifact.version, source.version);
assert.equal(basename(artifact.filename), artifact.filename);
const file = resolve('artifacts', artifact.filename), bytes = readFileSync(file);
assert.equal(bytes.length, artifact.size);
assert.equal(createHash('sha256').update(bytes).digest('hex'), artifact.sha256);
assert.equal(`sha512-${createHash('sha512').update(bytes).digest('base64')}`, artifact.integrity);
const git = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true });
assert.equal(git.status, 0); assert.equal(git.stdout.trim(), release.sourceCommit);
const registryUrl = `https://registry.npmjs.org/${encodeURIComponent(npmPackageName)}/${source.version}`;
async function published() {
  const response = await fetch(registryUrl, { signal: AbortSignal.timeout(30000) });
  if (response.status === 404) return false;
  assert.ok(response.ok, `npm registry HTTP ${response.status}`);
  const value = await response.json();
  assert.equal(value.name, npmPackageName); assert.equal(value.version, source.version);
  assert.equal(value.dist?.integrity, artifact.integrity, 'Published npm version differs from the verified CI artifact');
  return true;
}
if (!await published()) {
  const invocation = npmCommand(['publish', file, '--access', 'public', '--registry=https://registry.npmjs.org/', '--ignore-scripts']);
  const result = spawnSync(invocation.command, invocation.args, { stdio: 'inherit', windowsHide: true });
  if (result.error || result.status !== 0) throw result.error ?? new Error(`npm publication failed (${result.status})`);
  assert.equal(await published(), true, 'Published npm version is not visible');
}
console.log(`Verified npm publication: ${npmPackageName}@${source.version}`);
