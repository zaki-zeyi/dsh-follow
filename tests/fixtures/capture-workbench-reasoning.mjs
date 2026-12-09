// Capture actual dist via the isolated native-host fixture; never builds or uses a live profile.
// Usage: node tests/fixtures/capture-workbench-reasoning.mjs before|after
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, expect } from '@playwright/test';

const stage = process.argv[2];
assert.ok(['before', 'after'].includes(stage), 'Expected before or after');
const before = stage === 'before';
const root = fileURLToPath(new URL('../../', import.meta.url));
const evidenceDir = resolve(root, 'review-evidence/workbench-reasoning');
const baseCommit = '2017d6c9cb202d267da0c1a0afdcc05d27994995';
const baseVersion = '0.13.79';
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const gitBlob = bytes => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const baseline = new Map(git('ls-tree', '-rz', baseCommit, '--', 'dist').split('\0').filter(Boolean).map(entry => {
  const [record, path] = entry.split('\t');
  return [path, record.split(' ')[2]];
}));
assert.ok(baseline.has('dist/index.html'), 'Baseline has no tracked distribution');
function verifyBase() {
  assert.equal(git('rev-parse', 'HEAD').trim(), baseCommit, 'Unexpected HEAD; do not capture BEFORE');
  assert.equal(git('status', '--short', '--untracked-files=all', '--', 'dist'), '', 'Unexpected dist changes; do not capture BEFORE');
}
if (before) verifyBase();

const probe = createServer().listen(0, '127.0.0.1');
await once(probe, 'listening');
const { port } = probe.address();
await new Promise((done, reject) => probe.close(error => error ? reject(error) : done()));
const origin = `http://127.0.0.1:${port}`;
const scene = '/?view=library';
const modelEndpoint = '/api/workbench-model';
const catalogEndpoint = `${modelEndpoint}?catalog=true`;
const provider = 'deepseek-official';
const pro = 'deepseek-pro';
const flash = 'deepseek-flash';
const reasoning = { efforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }], defaultEffort: 'high' };
const browserSettings = { viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1, colorScheme: 'light', locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce', serviceWorkers: 'block' };
const fixedTime = '2030-01-01T00:00:00Z';
const assetTypes = ['document', 'script', 'stylesheet'];
const beforeProof = before ? null : JSON.parse(await readFile(resolve(evidenceDir, 'before.json'), 'utf8'));
if (beforeProof) {
  assert.equal(beforeProof.baseCommit, baseCommit);
  assert.equal(beforeProof.captureHead, baseCommit);
  assert.equal(beforeProof.runtimeVersion, baseVersion);
  assert.ok(beforeProof.assets.every(asset => baseline.get(asset.path) === asset.gitBlob));
  assert.equal(sha256(await readFile(resolve(evidenceDir, 'before.png'))), beforeProof.screenshots[0].sha256);
}
const child = spawn(process.execPath, ['scripts/e2e-server.mjs'], {
  cwd: root, env: { E2E_TEST_PORT: String(port) }, stdio: ['ignore', 'ignore', 'pipe'],
});
let startupError, stderr = '';
child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
const stopped = new Promise(resolve => {
  child.once('error', error => { startupError = error; resolve(); });
  child.once('exit', resolve);
});

let browser;
try {
  let ready;
  const deadline = Date.now() + 15_000;
  while (!ready) {
    if (startupError || child.exitCode !== null || Date.now() >= deadline) {
      throw new Error(`Isolated E2E service did not start: ${startupError ?? stderr}`);
    }
    const health = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(750) }).catch(() => undefined);
    if (health?.ok) {
      const data = await health.json();
      if (data.application === 'industry-research') ready = data;
    }
    if (!ready) await delay(150);
  }
  if (before) assert.equal(ready.version, baseVersion, 'Unexpected runtime version for BEFORE');

  browser = await chromium.launch();
  if (beforeProof) {
    assert.equal(browser.version(), beforeProof.chromium);
    assert.deepEqual(browserSettings, beforeProof.browserSettings);
    assert.equal(scene, beforeProof.scene);
    assert.equal(fixedTime, beforeProof.fixedTime);
  }
  const page = await browser.newPage(browserSettings);
  await page.clock.setFixedTime(new Date(fixedTime));
  const responses = [];
  const putAttempts = [];
  page.on('request', request => {
    if (request.method() === 'PUT' && request.url() === origin + modelEndpoint) putAttempts.push(request.method());
  });
  page.on('response', response => {
    if (assetTypes.includes(response.request().resourceType()) && new URL(response.url()).origin === origin) responses.push(response);
  });
  // The base server strips catalog extensions. BEFORE changes only the catalog GET response;
  // the shipped renderer, styles, app shell, all other API responses and interactions stay real.
  await page.route('**/*', async route => {
    const url = route.request().url();
    if (new URL(url).origin !== origin) return route.abort();
    if (!before || url !== origin + catalogEndpoint || route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch({ maxRedirects: 0 });
    const json = await response.json();
    const model = json.groups?.find(group => group.id === provider)?.models.find(model => model.id === pro);
    if (model) model.reasoning = reasoning;
    return route.fulfill({ response, json });
  });

  await page.goto(origin + scene);
  const picker = page.getByRole('button', { name: '选择模型', exact: true });
  await expect(picker).toHaveText('请选择模型');
  const catalogResponse = page.waitForResponse(response => response.url() === origin + catalogEndpoint && response.request().method() === 'GET');
  await picker.click();
  const catalog = await catalogResponse;
  assert.ok(catalog.ok(), `Fixture catalog failed with HTTP ${catalog.status()}`);
  const catalogBody = await catalog.json();
  assert.equal(catalogBody.selection, null, 'Model must not be Applied');
  const group = catalogBody.groups.find(group => group.id === provider);
  assert.deepEqual(group.models.map(model => model.name), ['DeepSeek Flash', 'DeepSeek Pro']);
  assert.deepEqual(group.models.find(model => model.id === pro)?.reasoning, reasoning);
  assert.equal(group.models.find(model => model.id === flash)?.reasoning, undefined);
  if (beforeProof) assert.deepEqual(catalogBody, beforeProof.catalog.body, 'Browser must receive the same synthetic model catalog');

  const dialog = page.getByRole('dialog', { name: '选择模型', exact: true });
  const model = dialog.getByRole('combobox', { name: '模型', exact: true });
  const effort = dialog.getByRole('combobox', { name: '推理等级', exact: true });
  const select = async (name, id) => {
    await model.selectOption({ label: name });
    await expect(model).toHaveValue(JSON.stringify([provider, id]));
  };
  await expect(dialog).toBeVisible();
  await expect(model.locator('optgroup[label="DeepSeek"] option')).toHaveText(['DeepSeek Flash', 'DeepSeek Pro']);
  await select('DeepSeek Pro', pro);
  if (before) {
    await expect(effort).toHaveCount(0);
    await expect(dialog.getByRole('combobox')).toHaveCount(1);
  } else {
    await expect(effort).toBeVisible();
    await expect(effort.locator('option')).toHaveText(['模型默认', '低', '高']);
    await expect(effort.locator('option:checked')).toHaveText('模型默认');
  }
  await expect(dialog.getByRole('button', { name: '应用模型', exact: true })).toBeEnabled();
  await expect(picker).toHaveText('请选择模型');
  await page.evaluate(() => document.fonts.ready);

  const assets = await Promise.all(responses.map(async response => {
    const type = response.request().resourceType();
    const url = new URL(response.url());
    const path = type === 'document' ? 'dist/index.html' : 'dist' + decodeURIComponent(url.pathname);
    assert.ok(response.ok(), `Asset failed to load: ${url.pathname} (${response.status()})`);
    const bytes = await response.body();
    assert.deepEqual(bytes, await readFile(resolve(root, path)), `Browser response does not match worktree file: ${path}`);
    const blob = gitBlob(bytes);
    return { type, requestPath: url.pathname + url.search, path, gitBlob: blob, sha256: sha256(bytes), baselineGitBlob: baseline.get(path) ?? null, matchesBaseline: baseline.get(path) === blob };
  }));
  for (const type of assetTypes) assert.ok(assets.some(asset => asset.type === type), `Browser did not load ${type}`);
  if (before) {
    assert.ok(assets.every(asset => asset.matchesBaseline), 'Browser loaded HTML, JS or CSS outside the tracked baseline');
    verifyBase();
  } else {
    const baseScripts = new Set(beforeProof.assets.filter(asset => asset.type === 'script').map(asset => asset.gitBlob));
    assert.ok(assets.some(asset => asset.type === 'script' && !baseScripts.has(asset.gitBlob)), 'Browser still loads baseline JavaScript bytes');
  }

  const screenshots = [];
  const shoot = async name => {
    const file = `${name}.png`;
    const bytes = await page.screenshot({ animations: 'disabled' });
    screenshots.push({ file, bytes, sha256: sha256(bytes) });
  };
  assert.deepEqual(putAttempts, [], 'Model must stay unapplied');
  await shoot(stage);
  if (!before) {
    // The no-effort control case uses the very same open chooser, without applying a selection.
    await select('DeepSeek Flash', flash);
    await expect(effort).toHaveCount(0);
    await expect(dialog.getByRole('combobox')).toHaveCount(1);
    await expect(dialog.getByRole('button', { name: '应用模型', exact: true })).toBeEnabled();
    await shoot('after-flash');
  }
  assert.deepEqual(putAttempts, [], 'Model must stay unapplied');
  if (before) verifyBase();

  const proof = {
    stage, baseCommit, baseVersion, captureHead: git('rev-parse', 'HEAD').trim(), runtimeVersion: ready.version,
    origin, scene, chromium: browser.version(), browserSettings, fixedTime,
    catalog: { path: catalogEndpoint, source: before ? 'Native-host fixture API, with reasoning metadata added only to the BEFORE catalog GET via Playwright' : 'Native-host fixture API (no response override)', body: catalogBody },
    matchedSelection: { provider, model: pro, applyRequests: putAttempts.length },
    assets: assets.sort((a, b) => assetTypes.indexOf(a.type) - assetTypes.indexOf(b.type) || a.path.localeCompare(b.path)),
    screenshots: screenshots.map(({ file, sha256 }) => ({ file, sha256 })),
  };
  await mkdir(evidenceDir, { recursive: true });
  for (const { file, bytes } of screenshots) await writeFile(resolve(evidenceDir, file), bytes);
  await writeFile(resolve(evidenceDir, `${stage}.json`), JSON.stringify(proof, null, 2) + '\n');
  console.log(JSON.stringify(proof, null, 2));
} finally {
  try { await browser?.close(); }
  finally {
    if (!startupError && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await Promise.race([stopped, delay(3000, undefined, { ref: false })]);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await stopped;
      }
    }
  }
}
