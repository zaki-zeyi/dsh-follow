import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

test('npm bootstrap retains its registry identity when mounting a legacy-named business payload', async t => {
  const root = mkdtempSync(join(tmpdir(), 'npm-bootstrap-identity-'));
  const name = '@advance-lion/dsh-industry-research';
  const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version;
  mkdirSync(join(root, 'plugin')); mkdirSync(join(root, 'server'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name, version, type: 'module' }));
  writeFileSync(join(root, 'plugin/index.mjs'), readFileSync(new URL('../plugin/index.mjs', import.meta.url)));
  // Use the real legacy payload and service; only the slot selection is a fixture.
  for (const file of ['plugin/payload.mjs', 'plugin/update-busy.mjs', 'plugin/update-operation.mjs', 'server/runtime.mjs']) {
    writeFileSync(join(root, file), `export * from ${JSON.stringify(new URL(`../${file}`, import.meta.url).href)};\n`);
  }
  writeFileSync(join(root, 'plugin/update-slots.mjs'), `export class UpdateSlots {
    constructor(_dir, version) { this.version = version; }
    pathFor() { return ${JSON.stringify(fileURLToPath(new URL('../plugin/payload.mjs', import.meta.url)))}; }
    async boot(mount) { this.runtime = await mount({kind: 'slot', version: this.version}); await this.runtime.confirm(); }
    async close() { await this.runtime?.dispose(); }
  }`);
  const cleanups = [], routes = new Map();
  const manager = { listBundles: async () => [{ name, installed: true, update: 'registry', version, source: version }],
    updateBundle() {}, listVersions() {} };
  function context(cleanups) {
    return { get: key => key === 'pluginManager' ? manager : undefined,
      effect(fn) { cleanups.push(fn()); },
      webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path); } },
      async plugin(plugin) { const nested = []; await plugin.apply(context(nested)); return { dispose: async () => {
        for (const cleanup of nested.reverse()) await cleanup();
      } }; },
    };
  }
  t.after(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); rmSync(root, { recursive: true, force: true }); });
  const { apply } = await import(pathToFileURL(join(root, 'plugin/index.mjs')).href);
  await apply(context(cleanups), { dataDir: join(root, 'data'), mode: 'demo', installedPackageName: 'untrusted-config' });
  const route = routes.get('/industry-research/official-update');
  let result;
  await route.handler({ method: 'GET', url: '/industry-research/official-update', headers: {} },
    { setHeader() {}, end(value) { result = JSON.parse(value); } });
  assert.equal(result.packageName, name);
  assert.equal(result.channel, 'registry');
  assert.equal(result.eligible, true);
  assert.equal(result.installedVersion, version);
});
