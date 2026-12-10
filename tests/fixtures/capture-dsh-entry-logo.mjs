// DSH_CLI_PATH=/path/to/dsh/lib/bin.js node tests/fixtures/capture-dsh-entry-logo.mjs before|after
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, expect } from '@playwright/test';

const stage = process.argv[2];
assert.ok(stage === 'before' || stage === 'after', 'Expected before or after');
const root = fileURLToPath(new URL('../../', import.meta.url));
const cli = process.env.DSH_CLI_PATH;
assert.ok(cli, 'Set DSH_CLI_PATH to the installed DSH lib/bin.js');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trimEnd();
const client = await readFile(join(root, 'plugin/client.js'), 'utf8');
const { name, version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const revision = git('rev-parse', 'HEAD');
const clientBlob = git('hash-object', 'plugin/client.js');
if (stage === 'before') {
  assert.equal(client.trimEnd(), git('show', 'HEAD:plugin/client.js'));
  assert.equal(version, JSON.parse(git('show', 'HEAD:package.json')).version);
}
const dir = await mkdtemp(join(tmpdir(), 'dsh-entry-logo-'));
const profile = join(dir, 'profiles', 'entry-review');
const evidence = join(root, 'review-evidence', 'dsh-entry-logo');
const settings = { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, colorScheme: 'light', locale: 'zh-CN', reducedMotion: 'reduce' };
let host, stopped, browser;
try {
  await mkdir(join(profile, 'node_modules'), { recursive: true });
  await symlink(root, join(profile, 'node_modules', name), 'junction');
  await writeFile(join(profile, 'package.json'), JSON.stringify({ name: 'entry-review', private: true,
    dependencies: { [name]: `link:${root}` }, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', name] } } }));
  const patch = join(dir, 'patch.json');
  await writeFile(patch, JSON.stringify([{ id: 'dsh-industry-research', config: { dataDir: join(dir, 'workbench'), mode: 'demo' } }]));
  host = spawn(process.execPath, ['--expose-internals', cli, '--profile', 'entry-review', '--patch', patch, '--no-open', '--port', '0'], {
    cwd: dir, env: { ...process.env, DSH_HOME: dir, LARK_CLI_COMMAND: join(dir, 'no-lark-cli') }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '', spawnError;
  for (const stream of [host.stdout, host.stderr]) stream.on('data', chunk => { log = (log + chunk).slice(-16000); });
  stopped = new Promise(resolve => { host.once('error', error => { spawnError = error; resolve(); }); host.once('exit', resolve); });
  let url;
  const deadline = Date.now() + 30000;
  while (!url) {
    if (spawnError || host.exitCode !== null || Date.now() >= deadline) {
      throw new Error(`Isolated DSH failed to start: ${spawnError ?? log.replace(/([?&]token=)[^\s&]+/g, '$1[REDACTED]')}`);
    }
    url = /dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s]+)/.exec(log)?.[1];
    if (!url) await delay(100);
  }
  browser = await chromium.launch();
  const page = await browser.newPage(settings);
  await page.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
  await page.goto(url);
  const preview = page.getByRole('button', { name: /^(Continue|继续)$/ });
  if (await preview.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) await preview.click();
  const entry = page.getByRole('button', { name: '资讯追踪平台', exact: true });
  await expect(entry).toBeVisible({ timeout: 25000 });
  if (stage === 'before') await expect(entry).toContainText('▤');
  else {
    const icon = entry.locator('svg[aria-hidden="true"]').filter({ has: page.locator('circle') });
    await expect(icon).toBeVisible();
    await expect(icon).toHaveCSS('filter', 'grayscale(1)');
    await expect(entry).not.toContainText('▤');
  }
  await entry.click();
  const logo = page.frameLocator('iframe[title="资讯追踪平台"]').locator('.industry-brand img');
  await expect(logo).toBeVisible({ timeout: 20000 });
  await expect.poll(() => logo.evaluate(img => img.complete && img.naturalWidth > 0)).toBe(true);
  const box = await entry.boundingBox();
  assert.ok(box && box.x >= 0 && box.y >= 0);
  const clip = { x: 0, y: 0, width: 520, height: Math.max(290, Math.ceil(box.y + box.height + 16)) };
  await page.mouse.move(500, clip.height - 4);
  await page.evaluate(() => document.fonts.ready);
  const imgUrl = await logo.evaluate(img => img.currentSrc);
  const img = await page.request.get(imgUrl);
  assert.ok(img.ok());
  const workbenchLogoSha256 = createHash('sha256').update(await img.body()).digest('hex');
  if (stage === 'after') {
    const before = JSON.parse(await readFile(join(evidence, 'before.json'), 'utf8'));
    assert.deepEqual(settings, before.settings);
    assert.equal(browser.version(), before.chromium);
    assert.equal(workbenchLogoSha256, before.workbenchLogoSha256);
    assert.deepEqual(clip, before.clip);
  }
  await mkdir(evidence, { recursive: true });
  await page.screenshot({ path: join(evidence, `${stage}.png`), animations: 'disabled', clip });
  const details = { stage, revision, version, clientBlob, workbenchLogoSha256, chromium: browser.version(), settings, clip };
  await writeFile(join(evidence, `${stage}.json`), JSON.stringify(details, null, 2) + '\n');
  console.log(JSON.stringify(details));
} finally {
  await browser?.close();
  if (host) {
    host.kill('SIGTERM');
    await Promise.race([stopped, delay(2000)]);
    if (host.exitCode === null && host.signalCode === null) host.kill('SIGKILL');
  }
  await rm(dir, { recursive: true, force: true });
}
