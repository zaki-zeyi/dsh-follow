import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { checkArtifactBytes, checkMainSource, checkRelease, previewTag } from '../scripts/release-preview.mjs';

const name = 'dsh-industry-research';
const version = '0.13.49';
const sourceCommit = '1'.repeat(40);
const tag = `v${version}-preview.1`;
const sha256 = contents => createHash('sha256').update(contents).digest('hex');

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-preview-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = `${name}-${version}.tgz`;
  const zipFilename = `${name}-${version}-desktop.zip`;
  writeFileSync(join(dir, filename), 'example TGZ');
  writeFileSync(join(dir, zipFilename), 'example ZIP');
  writeFileSync(join(dir, `${filename}.sha256`), `${sha256('example TGZ')}  ${filename}\n`);
  writeFileSync(join(dir, `${zipFilename}.sha256`), `${sha256('example ZIP')}  ${zipFilename}\n`);
  writeFileSync(join(dir, 'plugin-release.json'), JSON.stringify({ name, version, sourceCommit, filename,
    size: Buffer.byteLength('example TGZ'), sha256: sha256('example TGZ'), zipFilename, zipSha256: sha256('example ZIP') }));
  return { dir, filename, zipFilename };
}

function previewDetails(files) {
  return [
    { tag_name: tag, draft: false, prerelease: true, immutable: true, target_commitish: sourceCommit,
      author: { login: 'github-actions[bot]' }, assets: structuredClone(files) },
    { version, sourceCommit, ref: { ref: `refs/tags/${tag}`, object: { type: 'commit', sha: sourceCommit } }, preview: true, files },
  ];
}

test('Preview naming leaves the installation version stable', () => {
  assert.equal(previewTag(version), tag);
  for (const invalid of ['v0.13.49', '0.13.49-preview.1', '0.13.049', '../0.13.49']) assert.throws(() => previewTag(invalid));
});

test('Preview archives, both sidecars and source manifest are checked as one set', t => {
  const { dir, filename, zipFilename } = fixture(t);
  const files = checkArtifactBytes(dir, version, sourceCommit);
  assert.equal(files.length, 5);
  assert.throws(() => checkArtifactBytes(dir, version, '2'.repeat(40)));
  writeFileSync(join(dir, `${filename}.sha256`), `${'0'.repeat(64)}  ${filename}\n`);
  assert.throws(() => checkArtifactBytes(dir, version, sourceCommit));
  writeFileSync(join(dir, `${filename}.sha256`), `${sha256('example TGZ')}  ${filename}\n`);
  writeFileSync(join(dir, zipFilename), 'modified ZIP');
  assert.throws(() => checkArtifactBytes(dir, version, sourceCommit));
});

test('only an immutable Actions Preview on the exact source tag with matching assets can be promoted', t => {
  const { dir } = fixture(t);
  const files = checkArtifactBytes(dir, version, sourceCommit);
  const [release, options] = previewDetails(files);
  checkRelease(release, options);
  for (const bad of [
    { draft: true }, { prerelease: false }, { immutable: false }, { author: { login: 'someone' } },
    { target_commitish: 'main' }, { assets: files.slice(1) }, { assets: [...files, files[0]] },
    { assets: [{ ...files[0], digest: `sha256:${'0'.repeat(64)}` }, ...files.slice(1)] },
  ]) assert.throws(() => checkRelease({ ...release, ...bad }, options));
  assert.throws(() => checkRelease(release, { ...options, ref: { ...options.ref, object: { type: 'commit', sha: '2'.repeat(40) } } }));
});

test('stable recovery requires the same published assets and a separate update manifest', t => {
  const { dir } = fixture(t);
  const files = checkArtifactBytes(dir, version, sourceCommit);
  const [release, options] = previewDetails(files);
  const stableTag = `v${version}`;
  release.tag_name = stableTag;
  release.prerelease = false;
  options.preview = false;
  options.ref.ref = `refs/tags/${stableTag}`;
  assert.throws(() => checkRelease(release, options));
  release.assets.push({ name: 'update-manifest.json', size: 12, digest: `sha256:${'0'.repeat(64)}` });
  checkRelease(release, options);
  assert.throws(() => checkRelease({ ...release, draft: true }, options));
  release.assets[0].size++;
  assert.throws(() => checkRelease(release, options));
});

test('promotion allows an index-only advance but rejects superseded source and unrelated commits', t => {
  const { dir } = fixture(t);
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  const commit = message => {
    git('add', '.');
    git('-c', 'user.name=test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgsign=false', 'commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '--initial-branch=main');
  const source = commit('source');
  checkMainSource(git, source);
  git('switch', '-c', 'other');
  writeFileSync(join(dir, 'dsh-plugin-index.json'), '{}');
  const other = commit('unrelated even if only index changed');
  git('switch', 'main');
  assert.throws(() => checkMainSource(git, other));
  writeFileSync(join(dir, 'dsh-plugin-index.json'), '[]');
  commit('index');
  checkMainSource(git, source);
  writeFileSync(join(dir, 'new-source'), 'newer source');
  commit('new source');
  assert.throws(() => checkMainSource(git, source), /Main source changed/);
});
