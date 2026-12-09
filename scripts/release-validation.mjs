import { createHash } from 'node:crypto';

const acceptedPackageNames = new Set(['dsh-follow', 'dsh-industry-research']);
const commit = /^[a-f0-9]{40}$/;
const repository = 'https://github.com/zaki-zeyi/dsh-follow';

export function newerVersion(candidate, installed) {
  const next = /^(\d+)\.(\d+)\.(\d+)$/.exec(candidate);
  const current = /^(\d+)\.(\d+)\.(\d+)$/.exec(installed);
  if (!next || !current) return false;
  for (let i = 1; i <= 3; i++) if (Number(next[i]) !== Number(current[i])) return Number(next[i]) > Number(current[i]);
  return false;
}

// Downstream packaging must use the exact assets of an immutable, stable GitHub Release.
export function verifyRelease(release, bytes, expectedRepository = repository) {
  const downloadUrl = (version, asset) => `${expectedRepository}/releases/download/v${version}/${asset}`;
  if (release.immutable !== true || release.draft !== false || release.prerelease !== false) {
    throw new Error('An immutable stable release is required');
  }
  const asset = release.assets?.find(item => item.name === 'update-manifest.json');
  if (!asset || `sha256:${createHash('sha256').update(bytes).digest('hex')}` !== asset.digest) {
    throw new Error('The update manifest does not match the immutable release asset');
  }
  const manifest = JSON.parse(bytes.toString('utf8'));
  const { name, version } = manifest;
  if (manifest.schema !== 'dsh-industry-research/update/v1' || !acceptedPackageNames.has(name) ||
      !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version) || release.tag_name !== `v${version}` ||
      !commit.test(manifest.sourceCommit) || manifest.sourceCommit !== release.target_commitish ||
      !commit.test(manifest.installCommit) || manifest.installTag !== `plugin-install-v${version}` ||
      !/^[a-f0-9]{64}$/.test(manifest.archiveSha256) || manifest.archiveName !== `${name}-${version}.tgz` ||
      !Number.isSafeInteger(manifest.archiveSize) || manifest.archiveSize < 1) {
    throw new Error('The update manifest and release do not identify the same plugin version and commit');
  }
  if (asset.browser_download_url !== downloadUrl(version, asset.name)) throw new Error('The update manifest URL does not match the release');
  const archive = release.assets.find(item => item.name === manifest.archiveName);
  if (!archive || archive.size !== manifest.archiveSize || archive.digest !== `sha256:${manifest.archiveSha256}` ||
      archive.browser_download_url !== downloadUrl(version, manifest.archiveName)) {
    throw new Error('The archive does not match the immutable release and update manifest');
  }
  return manifest;
}
