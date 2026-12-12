import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { newerVersion, verifyRelease } from './release-validation.mjs';

const repo = 'zaki-zeyi/dsh-follow';
const repository = `https://github.com/${repo}`;

export function createDshPluginIndex(release, bytes, installerRef) {
  const manifest = verifyRelease(release, bytes);
  const { name, version, installCommit, installTag } = manifest;
  const published = Date.parse(release.published_at);
  if (!Number.isFinite(published) || published <= 0) throw new Error('The release needs a valid publication time');
  if (installerRef.ref !== `refs/tags/${installTag}` || installerRef.object?.type !== 'commit' ||
      installerRef.object.sha !== installCommit) {
    throw new Error('The published installer tag does not match the verified update manifest');
  }
  const title = { zh: '资讯追踪平台', en: 'Information Tracking Platform' };
  return {
    format: 1,
    verifiedRelease: {
      schema: 'dsh-industry-research/release-mirror/v1',
      manifest: bytes.toString('utf8'),
      release: {
        tag_name: release.tag_name,
        target_commitish: release.target_commitish,
        immutable: release.immutable,
        draft: release.draft,
        prerelease: release.prerelease,
        published_at: release.published_at,
        assets: release.assets.filter(item => [manifest.archiveName, 'update-manifest.json'].includes(item.name))
          .map(({ name, size, digest, browser_download_url }) => ({ name, size, digest, browser_download_url })),
      },
    },
    title,
    plugins: [{
      name,
      title,
      description: { zh: '公司信息库、主题追踪与日报周报', en: 'Company research, topic reports and scheduled digests' },
      repository: { url: repository },
      versions: [{
        version,
        publishTimestamp: Math.floor(published / 1000),
        source: { type: 'git', url: repository, commit: installCommit },
      }],
    }],
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const version = process.argv[2] ?? JSON.parse(readFileSync('package.json', 'utf8')).version;
  if (!/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version)) throw new Error('A stable release version is required');
  const gh = (path, ...args) => execFileSync('gh', ['api', `repos/${repo}/${path}`, ...args], { timeout: 60_000 });
  const release = JSON.parse(gh(`releases/tags/v${version}`));
  const assetId = release.assets?.find(asset => asset.name === 'update-manifest.json')?.id;
  if (!Number.isSafeInteger(assetId)) throw new Error('The release is missing update-manifest.json');
  const manifest = gh(`releases/assets/${assetId}`, '-H', 'Accept: application/octet-stream');
  const installerRef = JSON.parse(gh(`git/ref/tags/plugin-install-v${version}`));
  const index = createDshPluginIndex(release, manifest, installerRef);
  mkdirSync('artifacts', { recursive: true });
  writeFileSync('artifacts/dsh-plugin-index.json', JSON.stringify(index, null, 2) + '\n');

  if (process.argv.includes('--check-main')) {
    const file = JSON.parse(gh('contents/dsh-plugin-index.json?ref=main'));
    const current = JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'));
    const published = current.plugins?.find(plugin => plugin.name === index.plugins[0].name)?.versions?.[0]?.version;
    if (JSON.stringify(current) !== JSON.stringify(index) && !newerVersion(published, version)) {
      throw new Error('Merge artifacts/dsh-plugin-index.json in an index-only pull request, then rerun this job');
    }
  }
  console.log(`Verified DSH Git index for v${version}`);
}
