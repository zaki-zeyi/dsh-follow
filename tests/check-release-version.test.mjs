import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { checkReleaseVersion } from '../scripts/check-release-version.mjs';

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-release-check-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '--initial-branch=main');
  git('config', 'user.name', 'Release Test');
  git('config', 'user.email', 'release@example.test');
  const write = (file, value) => writeFileSync(join(cwd, file), value);
  const version = value => {
    write('package.json', JSON.stringify({ version: value }));
    write('package-lock.json', JSON.stringify({ version: value, packages: { '': { version: value } } }));
  };
  const summary = value => write('README.md', `# Test project\n\n## 最新版本 · v${value}\n\n- New behavior\n`);
  const commit = () => { git('add', '.'); git('commit', '-m', 'Test source update'); return git('rev-parse', 'HEAD'); };
  version('1.0.0');
  mkdirSync(join(cwd, 'docs'));
  write('docs/release-1.0.0.md', '# First release\n');
  const initial = commit();
  git('tag', 'v1.0.0');
  return { cwd, git, write, version, summary, commit, initial, run: base => checkReleaseVersion(cwd, base) };
}

test('source changes without a new version fail the required check', t => {
  const f = fixture(t);
  f.write('app.js', 'new behavior'); f.commit();
  assert.throws(() => f.run(), /Every source update needs a new version/);
  f.version('1.0.1'); f.commit();
  assert.throws(() => f.run(), /Release notes missing/);
  f.write('docs/release-1.0.1.md', '# New behavior'); f.commit();
  assert.throws(() => f.run(), /Release summary missing/);
  f.summary('1.0.0'); f.commit();
  assert.throws(() => f.run(), /release section for v1.0.1/);
  f.write('README.md', '# Test project\n\n## 最新版本 · v1.0.1\n\n## History\n\n- Old behavior\n'); f.commit();
  assert.throws(() => f.run(), /release highlight for v1.0.1/);
  f.summary('1.0.1'); const sha = f.commit();
  assert.deepEqual(f.run(), { needed: true, version: '1.0.1', sha });
});
test('README release section may follow install and features without borrowing their bullets', t => {
  const f = fixture(t);
  f.version('1.0.1');
  f.write('docs/release-1.0.1.md', '# New behavior');
  const prefix = '# Test project\n\n## 安装和更新\n\n- Install guide\n\n## 功能列表\n\n- Feature\n\n';
  const history = '\n## 历史版本\n\n- Old behavior\n';
  const heading = '## 最新版本 · v1.0.1\n\n';
  for (const [section, error] of [
    [heading, /release highlight/],
    ['# 最新版本 · v1.0.1\n\n- New behavior\n', /release section/],
    [heading + '- New behavior\n\n## 最新版本 · v1.0.0\n\n- Another version\n', /release section/],
  ]) {
    f.write('README.md', prefix + section + history); f.commit();
    assert.throws(() => f.run(), error);
  }
  f.write('README.md', (prefix + heading + '- New behavior\n' + history).replaceAll('\n', '\r\n'));
  const sha = f.commit();
  assert.deepEqual(f.run(), { needed: true, version: '1.0.1', sha });
});

test('duplicate release and index-only changes do not publish again', t => {
  const f = fixture(t);
  assert.equal(f.run().needed, false);
  f.write('dsh-plugin-index.json', '{}'); f.commit();
  assert.equal(f.run().needed, false);
  assert.equal(f.run(f.initial).needed, false);
  f.write('README.md', 'Documentation update'); f.commit();
  assert.throws(() => f.run(f.initial), /increase the main version/);
});
test('concurrent PR cannot reuse a main version whose release is still running', t => {
  const f = fixture(t);
  f.version('1.0.1'); f.write('docs/release-1.0.1.md', '# Next'); const merged = f.commit();
  f.write('app.js', 'another PR'); f.commit();
  assert.throws(() => f.run(merged), /including versions still awaiting publication/);
  f.version('1.0.2'); f.write('docs/release-1.0.2.md', '# Following'); f.summary('1.0.2'); f.commit();
  assert.equal(f.run(merged).version, '1.0.2');
});
test('partial installation publication reserves its version; explicit minor version remains valid', t => {
  const f = fixture(t);
  f.git('tag', 'plugin-install-v1.0.1');
  f.version('1.0.1'); f.write('docs/release-1.0.1.md', '# Update'); f.commit();
  assert.throws(() => f.run(), /beyond 1.0.1/);
  f.version('1.1.0'); f.write('docs/release-1.1.0.md', '# Minor release'); f.summary('1.1.0'); f.commit();
  assert.equal(f.run().version, '1.1.0');
  f.write('package-lock.json', JSON.stringify({ version: '1.0.1' })); f.commit();
  assert.throws(() => f.run(), /must match/);
});
