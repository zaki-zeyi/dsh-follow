import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { prepareRelease } from '../scripts/prepare-release.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-auto-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, 'remote.git');
  const cwd = join(root, 'checkout');
  git(root, 'init', '--bare', '--initial-branch=main', remote);
  git(root, 'clone', remote, cwd);
  git(cwd, 'config', 'user.name', 'Release Test');
  git(cwd, 'config', 'user.email', 'release@example.test');
  function version(value) {
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'example', version: value }, null, 2) + '\n');
    writeFileSync(join(cwd, 'package-lock.json'), JSON.stringify({ version: value, packages: { '': { version: value } } }, null, 2) + '\n');
  }
  function commit(file, text) {
    writeFileSync(join(cwd, file), text);
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-m', `Update ${file}`);
    git(cwd, 'push', 'origin', 'HEAD:main');
    return git(cwd, 'rev-parse', 'HEAD');
  }
  version('0.13.28');
  const source = commit('app.js', 'initial\n');
  git(cwd, 'tag', 'v0.13.28');
  git(cwd, 'push', 'origin', '--tags');
  let latest = { draft: false, prerelease: false, tag_name: 'v0.13.28', target_commitish: source };
  const run = (options = {}) => prepareRelease({ cwd, repository: 'example/plugin', latestRelease: async () => latest, ...options });
  const show = name => JSON.parse(git(remote, 'show', `main:${name}`));
  return { root, remote, cwd, commit, version, run, show, setLatest: value => { latest = value; } };
}

test('ordinary source change publishes a new patch with synchronized lockfile and release notes', async t => {
  const f = fixture(t);
  f.commit('app.js', 'new behavior\n');
  const result = await f.run();
  assert.equal(result.needed, true);
  assert.equal(result.version, '0.13.29');
  assert.equal(git(f.remote, 'rev-parse', 'main'), result.sha);
  assert.equal(f.show('package.json').version, result.version);
  assert.equal(f.show('package-lock.json').packages[''].version, result.version);
  assert.match(git(f.remote, 'show', 'main:docs/release-0.13.29.md'), /Update app.js/);
  // A failed verification has no release/tag: retry the same prepared source.
  assert.deepEqual(await f.run(), result);
  git(f.cwd, 'tag', 'v0.13.29', result.sha);
  git(f.cwd, 'push', 'origin', '--tags');
  f.setLatest({ draft: false, prerelease: false, tag_name: 'v0.13.29', target_commitish: result.sha });
  f.commit('dsh-plugin-index.json', '{}\n');
  assert.deepEqual(await f.run(), { needed: false, sha: git(f.remote, 'rev-parse', 'main'), version: '0.13.29' });
});

test('manual minor version and authored release notes are preserved', async t => {
  const f = fixture(t);
  f.version('0.14.0');
  mkdirSync(join(f.cwd, 'docs'));
  const notes = '# Human authored release notes\n';
  f.commit('docs/release-0.14.0.md', notes);
  const result = await f.run();
  assert.equal(result.version, '0.14.0');
  assert.equal(git(f.remote, 'show', 'main:docs/release-0.14.0.md') + '\n', notes);
});

test('partial publication reserves its installation version; retry allocates the next patch', async t => {
  const f = fixture(t);
  f.commit('app.js', 'new behavior\n');
  const first = await f.run();
  git(f.cwd, 'tag', 'plugin-install-v0.13.29', first.sha);
  git(f.cwd, 'push', 'origin', '--tags');
  const second = await f.run();
  assert.equal(second.version, '0.13.30');
  assert.equal(git(f.remote, 'rev-parse', 'refs/tags/plugin-install-v0.13.29'), first.sha);
});

test('concurrent main push is retained and preparation retries on the newer source', async t => {
  const f = fixture(t);
  f.commit('app.js', 'new behavior\n');
  const other = join(f.root, 'other');
  git(f.root, 'clone', f.remote, other);
  let concurrent;
  const result = await f.run({ beforePush: async attempt => {
    if (attempt !== 0) return;
    writeFileSync(join(other, 'concurrent.js'), 'keep this update\n');
    git(other, 'add', '.');
    git(other, '-c', 'user.name=Other', '-c', 'user.email=other@example.test', 'commit', '-m', 'Concurrent change');
    git(other, 'push', 'origin', 'main');
    concurrent = git(other, 'rev-parse', 'HEAD');
  } });
  assert.equal(result.version, '0.13.29');
  assert.equal(git(f.remote, 'show', 'main:concurrent.js'), 'keep this update');
  git(f.remote, 'merge-base', '--is-ancestor', concurrent, result.sha);
  assert.match(git(f.remote, 'show', 'main:docs/release-0.13.29.md'), /Concurrent change/);
});

test('dirty checkout and inconsistent lock version fail without pushing', async t => {
  const f = fixture(t);
  const initial = git(f.remote, 'rev-parse', 'main');
  writeFileSync(join(f.cwd, 'app.js'), 'uncommitted work\n');
  await assert.rejects(f.run(), /must be clean/);
  assert.equal(readFileSync(join(f.cwd, 'app.js'), 'utf8'), 'uncommitted work\n');
  assert.equal(git(f.remote, 'rev-parse', 'main'), initial);
  f.commit('package-lock.json', JSON.stringify({ version: '0.13.27', packages: { '': { version: '0.13.27' } } }));
  const inconsistent = git(f.remote, 'rev-parse', 'main');
  await assert.rejects(f.run(), /must match/);
  assert.equal(git(f.remote, 'rev-parse', 'main'), inconsistent);
});

test('first publication keeps the chosen stable version', async t => {
  const f = fixture(t);
  git(f.cwd, 'tag', '-d', 'v0.13.28');
  git(f.cwd, 'push', 'origin', ':refs/tags/v0.13.28');
  f.setLatest(null);
  assert.equal((await f.run()).version, '0.13.28');
});
