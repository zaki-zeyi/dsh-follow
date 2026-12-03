import assert from 'node:assert/strict';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// Test-only Cordis probe, never packaged. It calls the very same official host services Discover uses.
export const inject = ['pluginManager', 'pluginMarket', 'webServer', 'hmr'];
const preferencesPath = '/api/industry/preferences';
const preferences = { dimensions: ['Native update acceptance'], sources: ['芯东西'] };

async function json(url, init) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(5_000) });
  assert.ok(response.ok, `${url}: HTTP ${response.status}`);
  return response.json();
}

export function apply(ctx, { result, phase, profile, indexes, indexed, name }) {
  const { pluginManager, pluginMarket } = ctx;
  const read = async key => {
    const { entries } = await pluginMarket.search(indexes[key], { sort: { kind: 'index' }, limit: 5, offset: 0 });
    assert.equal(entries.length, 1);
    const [entry] = entries;
    const [candidate] = entry.versions;
    assert.equal(entry.name, name);
    assert.equal(candidate.source.type, 'git');
    assert.equal(candidate.version, indexed[key].version);
    assert.equal(candidate.source.commit, indexed[key].commit);
    assert.ok(candidate.install.spec.endsWith(`#${indexed[key].commit}`), 'Discover must pass the pinned Git commit');
    return { ...entry, candidate };
  };
  const ready = async key => {
    const version = indexed[key].version, deadline = Date.now() + 45_000;
    let status, error;
    while (Date.now() < deadline) {
      try { status = await json(`${ctx.webServer.getOrigin()}/industry-research/status`); } catch (caught) { error = caught; }
      if (status?.state === 'error') throw new Error(status.message);
      if (status?.state === 'ready' && status.version === version) break;
      await delay(200);
    }
    assert.equal(status?.version, version, `Unexpected running version: ${JSON.stringify(status) ?? error}`);
    assert.equal(status.state, 'ready');
    const health = await json(status.url + '/api/health');
    assert.equal(health.version, version);
    assert.equal(health.ready, true);
    return status.url;
  };
  const installed = async key => {
    const installedManifest = JSON.parse(readFileSync(resolve(profile, 'node_modules', name, 'package.json')));
    const saved = JSON.parse(readFileSync(resolve(profile, 'package.json')));
    const { candidate, installation } = await read(key);
    assert.equal(installedManifest.version, indexed[key].version);
    assert.equal(saved.dependencies[name], candidate.install.spec, 'Profile must retain the exact Git origin and commit');
    assert.equal(installation.status, 'installed');
    assert.equal(installation.installedVersion, installedManifest.version);
    assert.equal(candidate.update, false);
    const url = await ready(key);
    return { url, source: candidate.install.spec, version: installedManifest.version };
  };
  async function run() {
    if (phase === 'restart') {
      const target = await installed('target');
      assert.deepEqual(await json(target.url + preferencesPath), preferences, 'Persisted workbench data survives a restart');
      return { target: target.version, source: target.source };
    }
    const initial = await read('base');
    assert.equal(initial.installation.status, 'not-installed');
    const installation = await pluginManager.installBundle(initial.candidate.install.spec, { enabled: true });
    assert.equal(installation.application, 'applied', JSON.stringify(installation));
    const baseline = await installed('base');
    assert.deepEqual(await json(baseline.url + preferencesPath, { method: 'PUT',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(preferences) }), preferences);

    const { candidate, installation: offer } = await read('target');
    assert.equal(offer.status, 'update-available');
    assert.equal(offer.installedVersion, baseline.version);
    assert.equal(candidate.update, true);
    const updated = await pluginManager.updateBundle(name, candidate.version, { spec: candidate.install.spec });
    assert.equal(updated.from, baseline.version);
    assert.equal(updated.to, candidate.version);
    assert.equal(updated.result.application, 'applied', JSON.stringify(updated));
    const target = await installed('target');
    assert.deepEqual(await json(target.url + preferencesPath), preferences, 'Persisted workbench data survives native HMR');

    const wrong = (await read('rejected')).candidate;
    assert.equal(wrong.update, true);
    const rejected = await pluginManager.updateBundle(name, wrong.version, { spec: wrong.install.spec });
    assert.equal(rejected.result.application, 'failed', JSON.stringify(rejected));
    assert.equal(rejected.restore?.application, 'applied', JSON.stringify(rejected));
    const restored = await installed('target');
    assert.deepEqual(await json(restored.url + preferencesPath), preferences, 'Persisted workbench data survives native rollback');
    return { base: baseline.version, target: target.version, source: target.source,
      rejected: wrong.version, restored: restored.version };
  }
  const done = info => {
    writeFileSync(`${result}.tmp`, JSON.stringify({ pid: process.pid, ...info }));
    renameSync(`${result}.tmp`, result);
  };
  void run().then(data => done({ ok: true, ...data }), error => done({ ok: false, error: error.stack }));
}
