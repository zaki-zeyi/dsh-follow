import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OfficialGitUpdates } from '../plugin/official-update.mjs';
import { npmPackageName } from '../plugin/update-release.mjs';
import { confirmUpdateRuntime } from '../plugin/update-operation.mjs';

function fixture(t, options = {}) {
  const cacheDir = mkdtempSync(join(tmpdir(), 'npm-update-'));
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }));
  let installed = { name: npmPackageName, installed: true, update: 'registry', version: '1.0.0', source: '1.0.0' };
  const calls = [], candidate = { version: '1.1.0', tags: ['latest'], bundle: true, prerelease: false };
  const manager = {
    listBundles: async () => [{ name: 'dsh-industry-research', installed: true, version: '8.0.0', update: 'registry' }, installed],
    listVersions: async name => { assert.equal(name, npmPackageName); return options.refusal ?? {
      status: 'listed', registry: 'https://registry.npmjs.org/', versions: [options.candidate ?? candidate],
    }; },
    updateBundle: async (name, version, args) => {
      calls.push({ name, version, args });
      if (options.failed) return { result: { application: 'failed' }, restore: { application: 'applied' } };
      installed = { ...installed, version, source: version };
      if (!options.unhealthy) confirmUpdateRuntime(cacheDir, version);
      return { result: { application: options.restart ? 'restart-required' : 'applied' } };
    },
  };
  const service = { active: new Set(), store: { list: () => options.busy ? [{ status: 'running' }] : [], setting() {}, saveSetting() {} } };
  const updater = new OfficialGitUpdates(service, () => manager, '1.0.0', { cacheDir, installedName: npmPackageName,
    request: () => { assert.fail('npm updates must not depend on GitHub'); }, confirmationTimeout: 10 });
  return { updater, calls, candidate, setInstalled: value => { installed = { ...installed, ...value }; } };
}

test('scoped npm uses official version lookup and registry update, never the unrelated unscoped package', async t => {
  const f = fixture(t), status = await f.updater.check();
  assert.equal(status.installedVersion, '1.0.0'); assert.equal(status.candidateVersion, '1.1.0');
  assert.equal(status.channel, 'registry');
  f.updater.start('1.1.0'); await f.updater.work;
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].name, npmPackageName);
  assert.equal(f.calls[0].args.registry, 'https://registry.npmjs.org/');
  assert.equal(Object.hasOwn(f.calls[0].args, 'spec'), false);
  assert.equal(f.updater.record().state, 'updated');
});

test('npm suggestions exclude preview, deprecated, incompatible and non-bundle versions', async t => {
  for (const invalid of [{ tags: ['next'] }, { prerelease: true }, { deprecated: 'removed' }, { incompatible: {} }, { bundle: false }]) {
    const f = fixture(t, { candidate: { version: '1.1.0', tags: ['latest'], bundle: true, ...invalid } });
    assert.equal((await f.updater.check()).candidateVersion, null);
    assert.throws(() => f.updater.start('1.1.0'), /重新检查/);
  }
});

test('npm failures, recovery, restart and missing runtime receipt preserve actual host result', async t => {
  for (const [options, state] of [[{ failed: true }, 'restored'], [{ restart: true }, 'restart-required'], [{ unhealthy: true }, 'failed']]) {
    const f = fixture(t, options); await f.updater.check(); f.updater.start('1.1.0'); await f.updater.work;
    assert.equal(f.updater.record().state, state);
  }
});

test('npm network failure, busy tasks and changed installation source do not invoke an update', async t => {
  const offline = fixture(t, { refusal: { status: 'refused', reason: 'network offline' } });
  assert.match((await offline.updater.check()).error, /offline/); assert.equal(offline.calls.length, 0);
  const busy = fixture(t, { busy: true }); await busy.updater.check(); busy.updater.start('1.1.0'); await busy.updater.work;
  assert.equal(busy.calls.length, 0);
  const changed = fixture(t); await changed.updater.check(); changed.setInstalled({ update: undefined, source: 'link:C:/local' });
  changed.updater.start('1.1.0'); await changed.updater.work; assert.equal(changed.calls.length, 0);
});
