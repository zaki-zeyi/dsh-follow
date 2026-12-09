// Run from the repository: node tests/fixtures/capture-workbench-model-picker.mjs before|after
// Optionally set WORKBENCH_CAPTURE_BASE to an already fetched baseline commit or ref.
// Owns an isolated real-app fixture on a private loopback port; never builds or launches a live DSH profile.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, expect } from '@playwright/test';

const stage = process.argv[2];
if (!['before', 'after'].includes(stage)) throw new Error('Expected before or after');
const root = fileURLToPath(new URL('../../', import.meta.url));
const evidence = resolve(root, 'review-evidence/workbench-model-picker');
const baseRef = process.env.WORKBENCH_CAPTURE_BASE || '328a79a83be3054498457a0a82a487fb00d72974';
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
let baseCommit;
try {
  baseCommit = git('rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`).trim();
} catch (error) {
  throw new Error(`Cannot resolve capture baseline ${baseRef}; fetch it or set WORKBENCH_CAPTURE_BASE.`, { cause: error });
}
const baseline = new Map();
for (const entry of git('ls-tree', '-rz', baseCommit, '--', 'dist').split('\0').filter(Boolean)) {
  const tab = entry.indexOf('\t');
  const [, kind, oid] = entry.slice(0, tab).split(' ');
  if (kind === 'blob') baseline.set('/' + entry.slice(tab + 1 + 'dist/'.length), oid);
}
if (!baseline.has('/index.html')) throw new Error(`Capture baseline ${baseCommit} has no tracked dist/index.html.`);
const portProbe = createServer().listen(0, '127.0.0.1');
await once(portProbe, 'listening');
const port = portProbe.address().port;
await new Promise((done, reject) => portProbe.close(error => error ? reject(error) : done()));
const origin = `http://127.0.0.1:${port}`;
const scene = origin + '/';
const viewport = { width: 1440, height: 1000 };

const health = () => fetch(origin + '/api/health', { signal: AbortSignal.timeout(750) }).catch(() => undefined);
const child = spawn(process.execPath, ['scripts/e2e-server.mjs'], {
  cwd: root, env: { ...process.env, E2E_TEST_PORT: String(port) }, stdio: ['ignore', 'ignore', 'pipe'],
});
let stderr = '';
let startupError;
child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
const stopped = new Promise(resolve => {
  child.once('error', error => { startupError = error; resolve(); });
  child.once('exit', resolve);
});

function blobId(bytes) {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

let browser;
try {
  const deadline = Date.now() + 15_000;
  for (;;) {
    if (startupError || child.exitCode !== null || Date.now() >= deadline) {
      throw new Error(`Isolated E2E service failed to start: ${startupError ?? stderr}`);
    }
    const probe = await health();
    if (probe?.ok && (await probe.json()).application === 'industry-research') break;
    await delay(150);
  }

  browser = await chromium.launch();
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1, colorScheme: 'light', locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce' });
  await page.clock.setFixedTime(new Date('2030-01-01T00:00:00Z'));
  const responses = [];
  page.on('response', response => {
    if (['document', 'script', 'stylesheet'].includes(response.request().resourceType()) &&
        new URL(response.url()).origin === origin) responses.push(response);
  });
  await page.goto(scene);
  await expect(page.getByRole('heading', { name: '主题追踪', level: 1, exact: true })).toBeVisible();
  const top = page.locator('.industry-top');
  await expect(top.getByRole('button', { name: '重新绑定', exact: true })).toBeVisible();
  await expect(top.getByRole('button', { name: '设置', exact: true })).toBeVisible();
  await expect(page.getByRole('navigation', { name: '研究空间' })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const picker = top.getByRole('button', { name: '选择模型', exact: true });
  if (stage === 'before') await expect(picker).toHaveCount(0);
  else await expect(picker).toBeEnabled();
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => document.fonts.ready);
  const assets = await Promise.all(responses.map(async response => {
    const path = decodeURIComponent(new URL(response.url()).pathname);
    if (!response.ok()) throw new Error(`Asset failed to load: ${path} (${response.status()})`);
    return { path, type: response.request().resourceType(), oid: blobId(await response.body()) };
  }));
  for (const type of ['document', 'script', 'stylesheet']) {
    if (!assets.some(asset => asset.type === type)) throw new Error(`No ${type} response loaded from ${origin}.`);
  }
  // Compare only code the browser actually loaded, not logo images or unused chunks.
  const differences = assets.filter(({ path, oid }) => baseline.get(path === '/' ? '/index.html' : path) !== oid);
  if (stage === 'before' && differences.length > 0) {
    throw new Error(`Before is not the tracked build at ${baseCommit}: ${JSON.stringify(differences)}`);
  }
  if (stage === 'after' && differences.length === 0) {
    throw new Error(`After still uses the tracked build at ${baseCommit}.`);
  }

  await mkdir(evidence, { recursive: true });
  async function shoot(name) {
    const png = await page.screenshot({ path: resolve(evidence, `${name}.png`), animations: 'disabled' });
    console.log(`${name}.png SHA-256 ${createHash('sha256').update(png).digest('hex')}`);
  }
  await shoot(stage);
  if (stage === 'after') {
    await picker.click();
    const dialog = page.getByRole('dialog', { name: '选择模型', exact: true });
    await expect(dialog).toBeVisible();
    const select = dialog.getByRole('combobox', { name: '模型', exact: true });
    await expect(select).toBeEnabled();
    await expect.poll(() => select.locator('optgroup option').count()).toBeGreaterThanOrEqual(2);
    await expect(dialog.getByRole('button', { name: '应用模型', exact: true })).toBeVisible();
    await shoot('after-dialog');
  }
  for (const { path, oid } of assets) console.log(`${path} Git blob ${oid}`);
  console.log(`Baseline commit ${baseCommit}`);
  console.log(`Chromium ${browser.version()} · ${viewport.width}×${viewport.height} · DPR 1 · ${origin}`);
} finally {
  try { await browser?.close(); }
  finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await Promise.race([stopped, delay(3000, undefined, { ref: false })]);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await stopped;
      }
    }
  }
}
