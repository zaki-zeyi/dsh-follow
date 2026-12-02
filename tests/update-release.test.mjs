import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readVerifiedRelease } from '../plugin/update-release.mjs';
import { createDshPluginIndex } from '../scripts/write-dsh-plugin-index.mjs';

function fixture() {
  const version = '1.1.0', source = 'a'.repeat(40), installer = 'b'.repeat(40);
  const archiveName = `dsh-industry-research-${version}.tgz`;
  const base = `https://github.com/zaki-zeyi/dsh-industry-research/releases/download/v${version}/`;
  const manifest = Buffer.from(JSON.stringify({ schema: 'dsh-industry-research/update/v1', name: 'dsh-industry-research',
    version, sourceCommit: source, installCommit: installer, installTag: `plugin-install-v${version}`,
    archiveName, archiveSha256: 'c'.repeat(64), archiveSize: 123 }));
  const release = { tag_name: `v${version}`, target_commitish: source, immutable: true, draft: false, prerelease: false,
    published_at: '2026-12-02T00:00:00Z', assets: [
      { name: 'update-manifest.json', digest: `sha256:${createHash('sha256').update(manifest).digest('hex')}`, browser_download_url: base + 'update-manifest.json' },
      { name: archiveName, size: 123, digest: 'sha256:' + 'c'.repeat(64), browser_download_url: base + archiveName },
    ] };
  const index = createDshPluginIndex(release, manifest, { ref: `refs/tags/plugin-install-v${version}`, object: { type: 'commit', sha: installer } });
  const calls = [];
  const request = async url => {
    calls.push(url);
    if (url.includes('api.github.com')) return new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0' } });
    assert.equal(url, 'https://raw.githubusercontent.com/zaki-zeyi/dsh-industry-research/main/dsh-plugin-index.json');
    return new Response(JSON.stringify(index));
  };
  return { index, release, manifest, request, calls };
}

test('GitHub 403 限流时从公开索引取得完全相同的已验证正式更新，无需令牌', async () => {
  const f = fixture();
  const fallback = await readVerifiedRelease(f.request, '1.0.0');
  const primary = await readVerifiedRelease(async url => new Response(url.includes('api.github.com') ? JSON.stringify(f.release) : f.manifest), '1.0.0');
  assert.deepEqual(fallback, primary);
  assert.equal(f.calls.length, 2);
  assert.equal(await readVerifiedRelease(f.request, '1.1.0'), null);
  assert.equal(await readVerifiedRelease(f.request, '1.2.0'), null);
});

test('限流、服务故障及网络超时使用备用索引；HTTP 权限错误和损坏响应不降级校验', async () => {
  for (const failure of [429, 502, new TypeError('fetch failed'), new DOMException('timeout', 'TimeoutError')]) {
    const f = fixture();
    const result = await readVerifiedRelease(async url => {
      if (!url.includes('api.github.com')) return f.request(url);
      if (typeof failure !== 'number') throw failure;
      return new Response('{}', { status: failure });
    }, '1.0.0');
    assert.equal(result.version, '1.1.0');
  }
  for (const response of [new Response('{}', { status: 401 }), new Response('not-json')]) {
    const f = fixture();
    await assert.rejects(readVerifiedRelease(async url => { assert.ok(url.includes('api.github.com')); return response; }, '1.0.0'));
  }
});

test('备用索引拒绝预发布、被替换的清单、错误提交和外部下载地址', async () => {
  for (const mutate of [
    f => { f.index.verifiedRelease.release.prerelease = true; },
    f => { f.index.verifiedRelease.release.immutable = false; },
    f => { f.index.verifiedRelease.manifest += ' '; },
    f => { f.index.plugins[0].versions[0].source.commit = 'd'.repeat(40); },
    f => { f.index.verifiedRelease.release.assets[1].browser_download_url = 'https://example.com/evil.tgz'; },
  ]) {
    const f = fixture(); mutate(f);
    await assert.rejects(readVerifiedRelease(f.request, '1.0.0'), /备用更新索引不可用/);
  }
});

test('旧索引只能确认已安装版本，不能绕过摘要校验安装新版；双通道失败仍可重试', async () => {
  const f = fixture(); delete f.index.verifiedRelease;
  assert.equal(await readVerifiedRelease(f.request, '1.1.0'), null);
  await assert.rejects(readVerifiedRelease(f.request, '1.0.0'), /校验信息尚未同步/);
  await assert.rejects(readVerifiedRelease(async () => new Response('{}', { status: 403 }), '1.0.0'), /备用更新索引不可用/);
  assert.equal((await readVerifiedRelease(fixture().request, '1.0.0')).version, '1.1.0');
});

test('API 返回无效正式包时不从备用索引掩盖校验失败', async () => {
  const f = fixture(); f.release.prerelease = true;
  await assert.rejects(readVerifiedRelease(async url => {
    assert.ok(url.includes('api.github.com')); return new Response(JSON.stringify(f.release));
  }, '1.0.0'), /正式版本/);
});
