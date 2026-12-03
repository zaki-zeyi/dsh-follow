import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { newerVersion, verifyRelease } from '../scripts/release-validation.mjs';
import { createDshPluginIndex } from '../scripts/write-dsh-plugin-index.mjs';

const version = '1.1.0', source = 'a'.repeat(40), installer = 'b'.repeat(40);
const archiveName = `dsh-industry-research-${version}.tgz`;
const base = `https://github.com/zaki-zeyi/dsh-industry-research/releases/download/v${version}/`;
function fixture() {
  const manifest = { schema: 'dsh-industry-research/update/v1', name: 'dsh-industry-research', version,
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
  const { release, bytes, manifest } = fixture();
  assert.deepEqual(verifyRelease(release, bytes), manifest);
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

test('publishing maintains the historical verified mirror without changing the native Git entry', () => {
  const { release, bytes, manifest } = fixture();
  const ref = { ref: `refs/tags/${manifest.installTag}`, object: { type: 'commit', sha: installer } };
  const index = createDshPluginIndex(release, bytes, ref);
  assert.equal(index.verifiedRelease.schema, 'dsh-industry-research/release-mirror/v1');
  assert.equal(index.verifiedRelease.manifest, bytes.toString('utf8'));
  assert.deepEqual(verifyRelease(index.verifiedRelease.release, bytes), manifest);
  assert.deepEqual(index.plugins[0].versions[0].source, { type: 'git', url: 'https://github.com/zaki-zeyi/dsh-industry-research', commit: installer });
});

test('a synchronizer may not overwrite a newer stable index, including across patch boundaries', () => {
  assert.equal(newerVersion('0.13.10', '0.13.9'), true);
  assert.equal(newerVersion('0.14.0', '0.13.99'), true);
  assert.equal(newerVersion('0.13.9', '0.13.10'), false);
  assert.equal(newerVersion('0.13.10', '0.13.10'), false);
  assert.equal(newerVersion('0.14.0-rc.1', '0.13.99'), false);
  assert.equal(newerVersion(undefined, '0.13.99'), false);
});
