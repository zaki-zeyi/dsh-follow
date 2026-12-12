import assert from 'node:assert/strict';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { dshBrowserCookie } from './dsh-browser-auth.mjs';

// Test-only Cordis probe. Verify fixed Git installs directly through the host.
export const inject = ['pluginManager', 'webServer', 'connection', 'hmr'];
const preferencesPath = '/api/industry/preferences';
const preferences = { dimensions: ['Native update acceptance'], sources: ['芯东西'] };

async function json(url, init) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(5_000) });
  assert.ok(response.ok, `${url}: HTTP ${response.status}`);
  return response.json();
}

export function apply(ctx, { result, phase, profile, base, target, rejected, name }) {
  const { pluginManager, connection, webServer } = ctx;
  const origin = webServer.getOrigin();
  let cookie;
  const ready = async version => {
    const deadline = Date.now() + 45_000;
    let status, error;
    while (Date.now() < deadline) {
      try { status = await json(`${origin}/industry-research/status`, { headers: { cookie } }); } catch (caught) { error = caught; }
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
  const verifyAdmission = async () => {
    for (const path of ['status', 'theme.css', 'session']) {
      const url = `${origin}/industry-research/${path}`;
      for (const { headers, code } of [
        { headers: {}, code: 401 },
        { headers: { cookie, origin: 'https://untrusted.invalid' }, code: 403 },
      ]) {
        const response = await fetch(url, { headers, signal: AbortSignal.timeout(5_000) });
        assert.equal(response.status, code, `${path} must reject before running its handler`);
        assert.equal(await response.text(), '');
        assert.equal(response.headers.get('cache-control'), 'no-store');
      }
    }
    const style = await fetch(`${origin}/industry-research/theme.css`, { headers: { cookie }, signal: AbortSignal.timeout(5_000) });
    assert.equal(style.status, 200);
    assert.match(style.headers.get('content-type'), /^text\/css/);
    assert.ok((await style.text()).trim());
  };
  const installed = async ({ version, spec }) => {
    const installedManifest = JSON.parse(readFileSync(resolve(profile, 'node_modules', name, 'package.json')));
    const saved = JSON.parse(readFileSync(resolve(profile, 'package.json')));
    assert.equal(installedManifest.version, version);
    assert.equal(saved.dependencies[name], spec, 'Profile must retain the exact Git origin and commit');
    return ready(version);
  };
  async function run() {
    cookie = await dshBrowserCookie(connection.authenticatedUrl(origin));
    if (phase === 'restart') {
      const url = await installed(target);
      await verifyAdmission();
      assert.deepEqual(await json(url + preferencesPath), preferences, 'Persisted workbench data survives a restart');
      return { target: target.version, source: target.spec };
    }
    const installation = await pluginManager.installBundle(base.spec, { enabled: true });
    assert.equal(installation.application, 'applied', JSON.stringify(installation));
    const baseline = await installed(base);
    assert.deepEqual(await json(baseline + preferencesPath, { method: 'PUT',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(preferences) }), preferences);

    const updated = await pluginManager.updateBundle(name, target.version, { spec: target.spec });
    assert.equal(updated.from, base.version);
    assert.equal(updated.to, target.version);
    assert.equal(updated.result.application, 'applied', JSON.stringify(updated));
    const upgraded = await installed(target);
    assert.deepEqual(await json(upgraded + preferencesPath), preferences, 'Persisted workbench data survives native HMR');

    const failed = await pluginManager.updateBundle(name, rejected.version, { spec: rejected.spec });
    assert.equal(failed.result.application, 'failed', JSON.stringify(failed));
    assert.equal(failed.restore?.application, 'applied', JSON.stringify(failed));
    const restored = await installed(target);
    assert.deepEqual(await json(restored + preferencesPath), preferences, 'Persisted workbench data survives native rollback');
    return { base: base.version, target: target.version, source: target.spec,
      rejected: rejected.version, restored: target.version };
  }
  const done = info => {
    writeFileSync(`${result}.tmp`, JSON.stringify({ pid: process.pid, ...info }));
    renameSync(`${result}.tmp`, result);
  };
  void run().then(data => done({ ok: true, ...data }), error => done({ ok: false, error: error.stack }));
}
