import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { newerVersion, verifyRelease } from '../scripts/release-validation.mjs';

const version = '1.1.0', source = 'a'.repeat(40), installer = 'b'.repeat(40);
const base = `https://github.com/zaki-zeyi/dsh-follow/releases/download/v${version}/`;
function fixture(name = 'dsh-industry-research') {
  const archiveName = `${name}-${version}.tgz`;
  const manifest = { schema: 'dsh-industry-research/update/v1', name, version,
    sourceCommit: source, installCommit: installer, installTag: `plugin-install-v${version}`,
    archiveName, archiveSha256: 'c'.repeat(64), archiveSize: 123 };
  const bytes = Buffer.from(JSON.stringify(manifest));
  const release = { tag_name: `v${version}`, target_commitish: source, immutable: true, draft: false, prerelease: false,
    published_at: '2026-12-02T00:00:00Z', assets: [
      { name: 'update-manifest.json', digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`, browser_download_url: base + 'update-manifest.json' },
      { name: archiveName, size: 123, digest: 'sha256:' + 'c'.repeat(64), browser_download_url: base + archiveName },
    ] };
  return { release, manifest, bytes };
}

test('release publishing accepts the immutable asset and its exact Git installer commit', () => {
  for (const name of ['dsh-industry-research', 'dsh-follow']) {
    const { release, bytes, manifest } = fixture(name);
    assert.deepEqual(verifyRelease(release, bytes), manifest);
  }
  const { release, bytes } = fixture('unrelated-plugin');
  assert.throws(() => verifyRelease(release, bytes), /same plugin version and commit/);
});

test('release publishing rejects a different source, wrong URL, or mismatched archive digest or size', () => {
  for (const mutate of [
    release => { release.target_commitish = installer; },
    release => { release.assets[0].browser_download_url = 'https://example.invalid/update-manifest.json'; },
    release => { release.assets[1].browser_download_url = 'https://example.invalid/package.tgz'; },
    release => { release.assets[1].digest = `sha256:${'d'.repeat(64)}`; },
    release => { release.assets[1].size++; },
  ]) {
    const { release, bytes } = fixture();
    mutate(release);
    assert.throws(() => verifyRelease(release, bytes));
  }
});

test('the legacy release step skips Discover publication without GitHub credentials', () => {
  const script = fileURLToPath(new URL('../scripts/publish-dsh-plugin-index.mjs', import.meta.url));
  const output = execFileSync(process.execPath, [script], { encoding: 'utf8', env: { ...process.env, GH_TOKEN: '' } });
  assert.match(output, /Discover index is frozen; no publication is needed/);
});

test('the frozen Discover index still points to its verified historical Git installation', () => {
  const index = JSON.parse(readFileSync(new URL('../dsh-plugin-index.json', import.meta.url), 'utf8'));
  assert.equal(index.format, 1);
  const { schema, manifest: bytes, release } = index.verifiedRelease;
  assert.equal(schema, 'dsh-industry-research/release-mirror/v1');
  // The frozen index records GitHub's URLs from before the repository rename.
  const manifest = verifyRelease(release, Buffer.from(bytes), 'https://github.com/zaki-zeyi/dsh-industry-research');
  const [entry] = index.plugins;
  assert.equal(entry.name, manifest.name);
  assert.deepEqual(entry.versions, [{ version: manifest.version, publishTimestamp: Date.parse(release.published_at) / 1000,
    source: { type: 'git', url: 'https://github.com/zaki-zeyi/dsh-industry-research', commit: manifest.installCommit } }]);
});

test('npm publishing compares stable versions without moving latest backwards', () => {
  assert.equal(newerVersion('0.13.10', '0.13.9'), true);
  assert.equal(newerVersion('0.14.0', '0.13.99'), true);
  assert.equal(newerVersion('0.13.9', '0.13.10'), false);
  assert.equal(newerVersion('0.13.10', '0.13.10'), false);
  assert.equal(newerVersion('0.14.0-rc.1', '0.13.99'), false);
  assert.equal(newerVersion(undefined, '0.13.99'), false);
});
