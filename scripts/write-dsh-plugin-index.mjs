import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { npmPackageName } from '../plugin/update-release.mjs';

const name = 'dsh-industry-research';
const repo = `zaki-zeyi/${name}`;
const repository = `https://github.com/${repo}`;
const stableTag = /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/;
const commit = /^[a-f0-9]{40}$/;

export function createDshPluginIndex(release, manifestBytes, installerRef, npmVersion) {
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

  if (manifest.npm && (manifest.npm.name !== npmPackageName || manifest.npm.version !== version ||
      !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(manifest.npm.integrity ?? '') || npmVersion?.name !== npmPackageName ||
      npmVersion.version !== version || npmVersion.dist?.integrity !== manifest.npm.integrity || !npmVersion.dsh?.bundle)) {
    throw new Error('The npm registry artifact does not match the verified release');
  }
  const index = {
    format: 1,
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
  if (manifest.npm) index.plugins.push({
    name: npmPackageName,
    title: { zh: '信息追踪平台（npm）', en: 'Information Tracking Platform (npm)' },
    description: { zh: '公司信息库、专题追踪与日报周报；使用 DSH 官方 npm 更新', en: 'Company research and reports with DSH registry updates' },
    repository: { url: repository },
    versions: [{ version, publishTimestamp: Math.floor(published / 1000), source: { type: 'npm', registry: 'https://registry.npmjs.org/' } }],
  });
  return index;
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
  const npm = JSON.parse(manifest).npm;
  let npmVersion;
  if (npm) {
    const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(npmPackageName)}/${npm.version}`);
    if (!response.ok) throw new Error(`npm registry HTTP ${response.status}`);
    npmVersion = await response.json();
  }
  const index = createDshPluginIndex(release, manifest, ref, npmVersion);
  writeFileSync(new URL('../dsh-plugin-index.json', import.meta.url), JSON.stringify(index, null, 2) + '\n');
}
