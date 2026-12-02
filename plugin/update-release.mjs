import { createHash } from 'node:crypto';

export const packageName = 'dsh-industry-research';
export const repository = 'https://github.com/zaki-zeyi/dsh-industry-research.git';
const releaseUrl = 'https://api.github.com/repos/zaki-zeyi/dsh-industry-research/releases/latest';
const indexUrl = 'https://raw.githubusercontent.com/zaki-zeyi/dsh-industry-research/main/dsh-plugin-index.json';
const commitPattern = /^[a-f0-9]{40}$/;
const downloadUrl = (version, name) => `https://github.com/zaki-zeyi/dsh-industry-research/releases/download/v${version}/${name}`;

export function newerVersion(candidate, installed) {
  const next = /^(\d+)\.(\d+)\.(\d+)$/.exec(candidate);
  const current = /^(\d+)\.(\d+)\.(\d+)$/.exec(installed);
  if (!next || !current) return false;
  for (let i = 1; i <= 3; i++) if (Number(next[i]) !== Number(current[i])) return Number(next[i]) > Number(current[i]);
  return false;
}

export async function readJson(response, maxBytes) {
  if (!response.ok) throw Object.assign(new Error(response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0'
    ? 'GitHub 更新接口暂时限流' : `更新服务返回 ${response.status}`), { status: response.status });
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > maxBytes) throw new Error('更新清单过大');
  return { bytes, value: JSON.parse(bytes.toString('utf8')) };
}

// Both installation paths consume the same immutable, digest-verified release.
export async function readVerifiedRelease(request = fetch, currentVersion) {
  let release;
  try {
    ({ value: release } = await readJson(await request(releaseUrl, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': packageName }, signal: AbortSignal.timeout(15_000),
    }), 128 * 1024));
  } catch (error) {
    // Only transport/availability errors fall back. Invalid releases must fail
    // closed; the public mirror is produced by the same verified index job.
    if (!(error.status === 403 || error.status === 429 || error.status >= 500 ||
      error instanceof TypeError || ['TimeoutError', 'AbortError'].includes(error.name))) throw error;
    try { return await readIndexRelease(request, currentVersion); }
    catch (fallback) { throw new Error(`${error.message}；备用更新索引不可用：${fallback.message}`); }
  }
  if (currentVersion && /^v\d+\.\d+\.\d+$/.test(release.tag_name ?? '') && !newerVersion(release.tag_name.slice(1), currentVersion)) return null;
  if (release.immutable !== true) throw new Error('正式发布未启用不可变保护，已暂停自动更新');
  if (release.draft !== false || release.prerelease !== false) throw new Error('更新目标不是已发布的正式版本');
  const asset = release.assets?.find(item => item.name === 'update-manifest.json');
  if (!asset || !/^sha256:[a-f0-9]{64}$/.test(asset.digest ?? '')) throw new Error('正式发布缺少可校验的更新清单');
  if (asset.browser_download_url !== downloadUrl(release.tag_name?.slice(1), 'update-manifest.json')) throw new Error('更新清单来源无效');
  const { bytes } = await readJson(await request(asset.browser_download_url, { signal: AbortSignal.timeout(15_000) }), 8 * 1024);
  return verifyRelease(release, bytes);
}

export function verifyRelease(release, bytes) {
  if (release.immutable !== true || release.draft !== false || release.prerelease !== false) throw new Error('更新目标不是不可变的正式版本');
  const asset = release.assets?.find(item => item.name === 'update-manifest.json');
  const manifest = JSON.parse(bytes.toString('utf8'));
  if (!asset || asset.browser_download_url !== downloadUrl(manifest.version, 'update-manifest.json')) throw new Error('更新清单来源无效');
  if (`sha256:${createHash('sha256').update(bytes).digest('hex')}` !== asset.digest) throw new Error('更新清单校验失败');
  if (manifest.schema !== 'dsh-industry-research/update/v1' || manifest.name !== packageName ||
    !/^\d+\.\d+\.\d+$/.test(manifest.version) || release.tag_name !== `v${manifest.version}` ||
    !commitPattern.test(manifest.sourceCommit) || manifest.sourceCommit !== release.target_commitish ||
    !commitPattern.test(manifest.installCommit) || manifest.installTag !== `plugin-install-v${manifest.version}` ||
    !/^[a-f0-9]{64}$/.test(manifest.archiveSha256) || manifest.archiveName !== `${packageName}-${manifest.version}.tgz` ||
    !Number.isSafeInteger(manifest.archiveSize) || manifest.archiveSize < 1 || !Number.isFinite(Date.parse(release.published_at))) {
    throw new Error('更新清单与正式发布不一致');
  }
  const archive = release.assets?.find(item => item.name === manifest.archiveName);
  if (!archive || archive.size !== manifest.archiveSize || archive.digest !== `sha256:${manifest.archiveSha256}` ||
    archive.browser_download_url !== downloadUrl(manifest.version, manifest.archiveName)) throw new Error('正式发布安装包与更新清单不一致');
  return { version: manifest.version, installCommit: manifest.installCommit, publishedAt: release.published_at,
    archive: { version: manifest.version, name: manifest.archiveName, size: manifest.archiveSize,
      sha256: manifest.archiveSha256, url: archive.browser_download_url } };
}

async function readIndexRelease(request, currentVersion) {
  const { value: index } = await readJson(await request(indexUrl, { cache: 'no-cache', signal: AbortSignal.timeout(15_000) }), 128 * 1024);
  const entry = index.plugins?.find(item => item.name === packageName)?.versions?.[0];
  if (index.format !== 1 || !/^\d+\.\d+\.\d+$/.test(entry?.version ?? '') || entry.source?.type !== 'git' ||
    entry.source.url !== repository.replace(/\.git$/, '') || !commitPattern.test(entry.source.commit ?? '')) throw new Error('官方 Git 更新索引无效');
  const mirror = index.verifiedRelease;
  // Older indexes can confirm an already-installed version, but cannot supply
  // an unverified update. New versions require the complete verified mirror.
  if (!mirror && currentVersion && !newerVersion(entry.version, currentVersion)) return null;
  if (mirror?.schema !== 'dsh-industry-research/release-mirror/v1' || typeof mirror.manifest !== 'string' ||
    Buffer.byteLength(mirror.manifest) > 8 * 1024) throw new Error('正式版本的校验信息尚未同步，请稍后重试');
  const candidate = verifyRelease(mirror.release, Buffer.from(mirror.manifest));
  if (candidate.version !== entry.version || candidate.installCommit !== entry.source.commit ||
    Date.parse(candidate.publishedAt) !== entry.publishTimestamp * 1000) throw new Error('更新索引与正式发布不一致');
  return currentVersion && !newerVersion(candidate.version, currentVersion) ? null : candidate;
}

export function trustedGitRepository(source) {
  return /^(?:(?:git\+)?https:\/\/github\.com\/|github:|(?:git\+ssh:\/\/git@github\.com\/|git@github\.com:))zaki-zeyi\/dsh-industry-research(?:\.git)?(?:#[a-z0-9._/-]+)?$/i.test(source ?? '');
}

export function trustedGitSource(source) {
  return /^(?:git\+)?https:\/\/github\.com\/zaki-zeyi\/dsh-industry-research(?:\.git)?#[a-f0-9]{40}$/i.test(source ?? '') ||
    /^github:zaki-zeyi\/dsh-industry-research#[a-f0-9]{40}$/i.test(source ?? '') ||
    /^(?:git\+ssh:\/\/git@github\.com\/|git@github\.com:)zaki-zeyi\/dsh-industry-research(?:\.git)?#[a-f0-9]{40}$/i.test(source ?? '');
}
