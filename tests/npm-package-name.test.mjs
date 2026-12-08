import assert from 'node:assert/strict';
import { test } from 'node:test';
import { npmPackageName } from '../scripts/npm-package-name.mjs';

test('npm packaging defaults to dsh-follow and supports explicit unscoped and scoped names', () => {
  assert.equal(npmPackageName(), 'dsh-follow');
  for (const name of ['dsh-follow', 'research-bundle', '@publisher/research-bundle', 'a'.repeat(214)]) {
    assert.equal(npmPackageName(name), name);
  }
});

test('npm package names cannot inject paths, specs, code or patch lines', () => {
  for (const name of ['', ' dsh-follow', 'dsh-follow\n', 'DSH-Follow', '-x', '../pkg', '@scope/../pkg',
    '@scope', '@scope/', 'scope/pkg', 'pkg@1.0.0', 'pkg\\child', 'pkg?search', "pkg'x", 'x'.repeat(215)]) {
    assert.throws(() => npmPackageName(name), { code: 'ERR_ASSERTION' });
  }
});
