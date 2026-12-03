import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const name = 'dsh-industry-research';
const versionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const commitPattern = /^[a-f0-9]{40}$/;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function previewTag(version) {
  assert.match(version, versionPattern, 'Expected a stable package version');
  return `v${version}-preview.1`;
}

function filenames(version) {
  const tgz = `${name}-${version}.tgz`;
  const zip = `${name}-${version}-desktop.zip`;
  return [tgz, zip, `${tgz}.sha256`, `${zip}.sha256`, 'plugin-release.json'];
}

export function checkArtifactBytes(directory, version, sourceCommit) {
  assert.match(sourceCommit, commitPattern);
  previewTag(version);
  const [tgz, zip, tgzHashFile, zipHashFile, manifestName] = filenames(version);
  const files = filenames(version).map(filename => {
    const bytes = readFileSync(join(directory, filename));
    return { name: filename, size: bytes.length, digest: `sha256:${sha256(bytes)}` };
  });
  const manifest = JSON.parse(readFileSync(join(directory, manifestName), 'utf8'));
  assert.equal(manifest.name, name);
  assert.equal(manifest.version, version);
  assert.equal(manifest.sourceCommit, sourceCommit);
  assert.equal(manifest.filename, tgz);
  assert.equal(manifest.zipFilename, zip);
  assert.equal(manifest.size, files[0].size);
  assert.equal(manifest.sha256, files[0].digest.slice(7));
  assert.equal(manifest.zipSha256, files[1].digest.slice(7));
  assert.equal(readFileSync(join(directory, tgzHashFile), 'utf8').trim(), `${manifest.sha256}  ${tgz}`);
  assert.equal(readFileSync(join(directory, zipHashFile), 'utf8').trim(), `${manifest.zipSha256}  ${zip}`);
  return files;
}

export function checkRelease(release, { version, sourceCommit, ref, preview, files }) {
  const tag = preview ? previewTag(version) : `v${version}`;
  assert.equal(release.tag_name, tag);
  assert.equal(release.draft, false);
  assert.equal(release.prerelease, preview);
  if (preview) assert.equal(release.author?.login, 'github-actions[bot]', 'Preview must come from the publishing workflow');
  assert.equal(release.immutable, true, 'Use a published immutable release');
  assert.match(sourceCommit, commitPattern);
  assert.equal(release.target_commitish, sourceCommit);
  assert.equal(ref.ref, `refs/tags/${tag}`);
  assert.equal(ref.object?.type, 'commit');
  assert.equal(ref.object?.sha, sourceCommit);
  const expected = [...filenames(version), ...(preview ? [] : ['update-manifest.json'])];
  assert.deepEqual(release.assets.map(asset => asset.name).sort(), expected.sort());
  for (const asset of release.assets) {
    assert.match(asset.digest, /^sha256:[a-f0-9]{64}$/);
    assert.ok(Number.isSafeInteger(asset.size) && asset.size > 0);
    const file = files?.find(item => item.name === asset.name);
    if (file) {
      assert.equal(asset.size, file.size, `${asset.name}: size mismatch`);
      assert.equal(asset.digest, file.digest, `${asset.name}: SHA256 mismatch`);
    }
  }
}

// The selected preview must be the current main source, ignoring only the
// separately maintained index. A newer source update must get its own approval.
export function checkMainSource(git, sourceCommit) {
  assert.match(sourceCommit, commitPattern);
  git('merge-base', '--is-ancestor', sourceCommit, 'HEAD');
  assert.equal(git('diff', '--name-only', sourceCommit, 'HEAD', '--', '.', ':(exclude)dsh-plugin-index.json'), '',
    'Main source changed: approve its new Preview instead');
}

function run(mode) {
  const repository = process.env.GITHUB_REPOSITORY;
  assert.match(repository, /^[\w.-]+\/[\w.-]+$/);
  const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', windowsHide: true });
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', windowsHide: true }).trim();
  const api = path => JSON.parse(gh('api', `repos/${repository}/${path}`));
  const lookup = tag => {
    try { return api(`releases/tags/${tag}`); }
    catch (error) {
      if (/\(HTTP 404\)/.test(String(error.stderr))) return null;
      throw error;
    }
  };
  const ref = tag => api(`git/ref/tags/${tag}`);
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
  const tag = previewTag(version);
  if (mode === 'publish') {
    const sourceCommit = git('rev-parse', 'HEAD');
    const files = checkArtifactBytes('artifacts', version, sourceCommit);
    if (!lookup(tag)) {
      gh('release', 'create', tag, ...files.map(file => `artifacts/${file.name}`), '--repo', repository,
        '--target', sourceCommit, '--title', tag, '--notes-file', `docs/release-${version}.md`, '--prerelease', '--latest=false');
    }
    checkRelease(lookup(tag), { version, sourceCommit, ref: ref(tag), preview: true, files });
  } else if (mode === 'promote') {
    assert.equal(process.env.APPROVED_PREVIEW, tag, `Approve the exact Preview for this main version: ${tag}`);
    const release = lookup(tag);
    assert.ok(release, 'No published Preview exists for this version');
    const sourceCommit = release.target_commitish;
    checkRelease(release, { version, sourceCommit, ref: ref(tag), preview: true });
    checkMainSource(git, sourceCommit);
    gh('release', 'download', tag, '--repo', repository, '--dir', 'artifacts');
    const files = checkArtifactBytes('artifacts', version, sourceCommit);
    checkRelease(release, { version, sourceCommit, ref: ref(tag), preview: true, files });
    const stableTag = `v${version}`;
    const existing = lookup(stableTag);
    if (existing) checkRelease(existing, { version, sourceCommit, ref: ref(stableTag), preview: false, files });
    for (const [key, value] of Object.entries({ sourceCommit, version, published: Boolean(existing) })) {
      appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
    }
  } else {
    throw new Error('Specify publish or promote');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) run(process.argv[2]);
