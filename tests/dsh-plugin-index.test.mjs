import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { createDshPluginIndex } from '../scripts/write-dsh-plugin-index.mjs';
import { indexGit, publishIndex } from '../scripts/publish-dsh-plugin-index.mjs';

const installer = 'a'.repeat(40);
const source = 'b'.repeat(40);
const installTag = 'plugin-install-v0.13.16';
const published = '2026-11-26T03:30:22Z';
function fixture(manifestOverrides = {}) {
  const manifest = Buffer.from(JSON.stringify({
    schema: 'dsh-industry-research/update/v1', name: 'dsh-industry-research', version: '0.13.16',
    installTag, installCommit: installer, sourceCommit: source, ...manifestOverrides,
    archiveName: 'dsh-industry-research-0.13.16.tgz', archiveSize: 123, archiveSha256: 'c'.repeat(64),
  }));
  return {
    manifest,
    release: { tag_name: 'v0.13.16', target_commitish: source, immutable: true, draft: false, prerelease: false, published_at: published,
      assets: [{ name: 'update-manifest.json', size: manifest.length, digest: 'sha256:' + createHash('sha256').update(manifest).digest('hex'),
        browser_download_url: 'https://github.com/zaki-zeyi/dsh-industry-research/releases/download/v0.13.16/update-manifest.json' },
      { name: 'dsh-industry-research-0.13.16.tgz', size: 123, digest: 'sha256:' + 'c'.repeat(64),
        browser_download_url: 'https://github.com/zaki-zeyi/dsh-industry-research/releases/download/v0.13.16/dsh-industry-research-0.13.16.tgz' }] },
    ref: { ref: `refs/tags/${installTag}`, object: { type: 'commit', sha: installer } },
  };
}

test('DSH Discover gets the verified installer commit, not a branch, tag or source commit', () => {
  const { release, manifest, ref } = fixture();
  const index = createDshPluginIndex(release, manifest, ref);
  assert.equal(index.format, 1);
  assert.equal(index.plugins[0].name, 'dsh-industry-research');
  assert.deepEqual(index.plugins[0].title, { zh: '信息追踪平台', en: 'Information Tracking Platform' });
  assert.deepEqual(index.plugins[0].versions, [{ version: '0.13.16', publishTimestamp: Date.parse(published) / 1000,
    source: { type: 'git', url: 'https://github.com/zaki-zeyi/dsh-industry-research', commit: installer } }]);
});

test('drafts, prereleases, mutable releases and invalid publication dates cannot replace the index', () => {
  const { release, manifest, ref } = fixture();
  for (const invalid of [{ draft: true }, { prerelease: true }, { immutable: false },
    { tag_name: 'v0.13.16-rc.1' }, { published_at: null }]) {
    assert.throws(() => createDshPluginIndex({ ...release, ...invalid }, manifest, ref), /immutable stable/);
  }
});

test('main publishes only the Git entry even when an older release contains npm metadata', () => {
  const { release, manifest, ref } = fixture({ npm: { name: '@advance-lion/dsh-industry-research', version: '0.13.16' } });
  const index = createDshPluginIndex(release, manifest, ref);
  assert.equal(index.plugins.length, 1);
  assert.equal(index.plugins[0].name, 'dsh-industry-research');
  assert.equal(index.plugins[0].versions[0].source.type, 'git');
});

test('a mismatched manifest, moved installer tag or unpinned commit cannot replace the index', () => {
  const { release, manifest, ref } = fixture();
  assert.throws(() => createDshPluginIndex(release, Buffer.concat([manifest, Buffer.from('\n')]), ref), /does not match/);
  assert.throws(() => createDshPluginIndex(release, manifest, { ...ref, object: { type: 'commit', sha: source } }), /same plugin version and commit/);
  for (const invalid of [{ version: '0.13.15' }, { name: 'other-plugin' }, { installCommit: 'release' }]) {
    const candidate = fixture(invalid);
    assert.throws(() => createDshPluginIndex(candidate.release, candidate.manifest, ref), /same plugin version and commit/);
  }
});

const indexed = version => ({ plugins: [{ name: 'dsh-industry-research', versions: [{ version }] }] });
const releaseIO = (f = fixture()) => ({
  loadRelease: tag => { assert.equal(tag, 'v0.13.16'); return f.release; },
  loadManifest: async () => f.manifest,
  loadInstallerRef: tag => { assert.equal(tag, installTag); return f.ref; },
});

test('publication queues the verified index; a retry opens a missing PR without rewriting the branch', async () => {
  let pending, writes = 0, opens = 0;
  const io = {
    ...releaseIO(),
    fetchHeads: () => ({ base: 'main-tip', pending: pending ? 'queued-tip' : null, pendingOnBase: !!pending }),
    readIndex: sha => sha === 'main-tip' ? indexed('0.13.15') : pending,
    writeBranch: (base, old, json, version) => {
      assert.equal(base, 'main-tip'); assert.equal(old, null); assert.equal(version, '0.13.16');
      pending = JSON.parse(json); writes++;
      assert.equal(pending.plugins[0].versions[0].source.commit, installer);
    },
    ensurePullRequest: () => {
      if (++opens === 1) throw new Error('PR permission unavailable');
      return 'https://example.test/pull/1';
    },
  };
  await assert.rejects(publishIndex('0.13.16', io), /PR permission/);
  assert.deepEqual(await publishIndex('0.13.16', io), {
    status: 'awaiting-merge', version: '0.13.16', pullRequest: 'https://example.test/pull/1',
  });
  assert.equal(writes, 1);
});

test('retry refreshes an identical pending index when main has advanced', async () => {
  const { release, manifest, ref } = fixture();
  const queued = createDshPluginIndex(release, manifest, ref);
  let refreshed = false;
  await publishIndex('0.13.16', {
    ...releaseIO(), fetchHeads: () => ({ base: 'new-main', pending: 'old-branch', pendingOnBase: false }),
    readIndex: sha => sha === 'new-main' ? indexed('0.13.15') : queued,
    writeBranch: (base, old, json) => {
      assert.equal(base, 'new-main'); assert.equal(old, 'old-branch');
      assert.deepEqual(JSON.parse(json), queued); refreshed = true;
    },
    ensurePullRequest: () => { assert.ok(refreshed); return 'https://example.test/pull/1'; },
  });
});

test('stale release reruns cannot replace a newer merged or pending index', async () => {
  for (const [main, pending, status] of [
    ['0.13.17', undefined, 'already-current'],
    ['0.13.15', '0.13.17', 'superseded'],
  ]) {
    const result = await publishIndex('0.13.16', {
      ...releaseIO(), fetchHeads: () => ({ base: 'main', pending }),
      readIndex: sha => indexed(sha === 'main' ? main : pending),
      writeBranch: () => assert.fail('stale release must not be written'),
      ensurePullRequest: () => assert.fail('stale release must not open a PR'),
    });
    assert.deepEqual(result, { status, version: '0.13.17' });
  }
});

test('unverified release never accesses the index branch', async () => {
  const f = fixture(); f.release.immutable = false;
  await assert.rejects(publishIndex('0.13.16', {
    ...releaseIO(f), fetchHeads: () => assert.fail('invalid release must not access the branch'),
  }), /immutable/);
});

test('automation pushes only an index diff against current main without changing the checkout', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'discovery-index-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const file = 'dsh-plugin-index.json';
  const remote = join(cwd, 'remote.git');
  git('init', '--bare', remote);
  git('init', '--initial-branch=main');
  git('config', 'user.name', 'Index Test');
  git('config', 'user.email', 'index@example.test');
  git('remote', 'add', 'origin', remote);
  writeFileSync(join(cwd, file), JSON.stringify(indexed('0.13.15')));
  git('add', file); git('commit', '-m', 'Initial index'); git('push', 'origin', 'main');
  const adapter = indexGit(cwd);
  const { base, pending } = adapter.fetchHeads();
  assert.equal(pending, null);
  adapter.writeBranch(base, pending, JSON.stringify(indexed('0.13.16')), '0.13.16');
  const first = adapter.fetchHeads().pending;

  writeFileSync(join(cwd, 'app.js'), 'new source\n');
  git('add', 'app.js'); git('commit', '-m', 'Later source update'); git('push', 'origin', 'main');
  const clone = join(cwd, 'runner');
  git('clone', '--branch', 'main', '--depth', '1', pathToFileURL(remote).href, clone);
  const runner = indexGit(clone);
  const second = runner.fetchHeads();
  assert.equal(second.pending, first);
  assert.equal(second.pendingOnBase, false);
  runner.writeBranch(second.base, first, JSON.stringify(indexed('0.13.17')), '0.13.17');
  const latest = adapter.fetchHeads();
  assert.deepEqual(adapter.readIndex(latest.base), indexed('0.13.15'));
  assert.deepEqual(adapter.readIndex(latest.pending), indexed('0.13.17'));
  assert.equal(git('merge-base', latest.base, latest.pending), latest.base);
  assert.equal(git('merge-base', first, latest.pending), first);
  assert.equal(git('diff', '--name-only', latest.base, latest.pending), file);
  assert.equal(git('rev-parse', 'HEAD'), latest.base);
  assert.equal(git('status', '--porcelain', '--untracked-files=no'), '');
  assert.equal(latest.pendingOnBase, true);

  git('switch', '--detach', latest.pending);
  writeFileSync(join(cwd, 'app.js'), 'unrelated change on the automation branch\n');
  git('add', 'app.js'); git('commit', '-m', 'Unrelated change');
  git('push', 'origin', 'HEAD:refs/heads/automation/dsh-discovery-index');
  assert.throws(() => adapter.fetchHeads(), /non-index changes/);
});
