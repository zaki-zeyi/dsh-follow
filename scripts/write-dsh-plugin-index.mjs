import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { verifyRelease } from '../plugin/update-release.mjs';

const name = 'dsh-industry-research';
const repo = `zaki-zeyi/${name}`;
const repository = `https://github.com/${repo}`;
const stableTag = /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/;
const commit = /^[a-f0-9]{40}$/;

export function createDshPluginIndex(release, manifestBytes, installerRef) {
  const version = stableTag.exec(release.tag_name)?.[1];
  const published = Date.parse(release.published_at);
  if (!version || release.immutable !== true || release.draft !== false || release.prerelease !== false ||
      !Number.isFinite(published) || published <= 0) {
    throw new Error('The DSH index requires a published, immutable stable GitHub release');
  }

  const digest = `sha256:${createHash('sha256').update(manifestBytes).digest('hex')}`;
  if (!release.assets?.some(asset => asset.name === 'update-manifest.json' && asset.digest === digest)) {
    throw new Error('The update manifest does not match the immutable release asset');
  }
  const manifest = JSON.parse(manifestBytes);
  const installTag = `plugin-install-v${version}`;
  if (manifest.schema !== 'dsh-industry-research/update/v1' || manifest.name !== name || manifest.version !== version ||
      manifest.installTag !== installTag || !commit.test(manifest.installCommit ?? '') ||
      installerRef.ref !== `refs/tags/${installTag}` || installerRef.object?.type !== 'commit' ||
      installerRef.object.sha !== manifest.installCommit) {
    throw new Error('The update manifest and published installer tag do not identify the same plugin version and commit');
  }

  // Store only the public fields the updater verifies. This mirror remains
  // readable from GitHub Raw when the anonymous REST API quota is exhausted.
  verifyRelease(release, manifestBytes);
  const verifiedRelease = { schema: 'dsh-industry-research/release-mirror/v1', manifest: manifestBytes.toString('utf8'),
    release: { tag_name: release.tag_name, target_commitish: release.target_commitish, immutable: release.immutable,
      draft: release.draft, prerelease: release.prerelease, published_at: release.published_at,
      assets: release.assets.filter(item => [manifest.archiveName, 'update-manifest.json'].includes(item.name))
        .map(({ name, size, digest, browser_download_url }) => ({ name, size, digest, browser_download_url })) } };
  return {
    format: 1,
    verifiedRelease,
    title: { zh: '信息追踪平台', en: 'Information Tracking Platform' },
    plugins: [{
      name,
      title: { zh: '信息追踪平台', en: 'Information Tracking Platform' },
      description: { zh: '公司信息库、专题追踪与日报周报', en: 'Company research, topic reports and scheduled digests' },
      repository: { url: repository },
      versions: [{
        version,
        publishTimestamp: Math.floor(published / 1000),
        source: { type: 'git', url: repository, commit: manifest.installCommit },
      }],
    }],
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const gh = (path, ...options) => execFileSync('gh', ['api', `repos/${repo}/${path}`, ...options], { timeout: 30000 });
  const release = JSON.parse(gh('releases/latest'));
  const asset = release.assets?.find(asset => asset.name === 'update-manifest.json');
  if (!stableTag.test(release.tag_name) || !Number.isSafeInteger(asset?.id)) {
    throw new Error('The latest release is missing a stable tag or update manifest');
  }
  const manifest = gh(`releases/assets/${asset.id}`, '-H', 'Accept: application/octet-stream');
  const ref = JSON.parse(gh(`git/ref/tags/plugin-install-${release.tag_name}`));
  const index = createDshPluginIndex(release, manifest, ref);
  writeFileSync(new URL('../dsh-plugin-index.json', import.meta.url), JSON.stringify(index, null, 2) + '\n');
}
