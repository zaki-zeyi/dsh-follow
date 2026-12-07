// With the repository's isolated E2E server running on port 3099:
// node tests/fixtures/capture-first-run.mjs before|after
import { chromium, expect } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { firstRunFixture } from './first-run-browser.mjs';

const stage = process.argv[2];
if (!['before', 'after'].includes(stage)) throw new Error('Expected before or after');
const browser = await chromium.launch();
try {
  const dir = 'review-evidence/first-run-gate';
  await mkdir(dir, { recursive: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1, colorScheme: 'light', locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce' });
  const now = Date.parse('2030-01-01T00:00:00Z');
  await page.clock.setFixedTime(new Date(now));
  await firstRunFixture(page, () => now);
  const navigation = await page.goto('http://127.0.0.1:3099/');
  if (stage === 'before') {
    await expect(page.getByRole('navigation', { name: '研究空间' })).toBeVisible();
    await expect(page.getByRole('button', { name: '绑定飞书', exact: true })).toBeVisible();
  } else {
    const qr = page.getByRole('img', { name: '飞书账号登录与应用绑定二维码' });
    await expect(qr).toBeVisible();
    await qr.evaluate(img => img.decode());
    await expect(page.getByRole('navigation', { name: '研究空间' })).toHaveCount(0);
  }
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: `${dir}/${stage}.png`, animations: 'disabled' });
  const assets = await page.locator('script[src],link[rel=stylesheet]').evaluateAll(nodes => nodes.map(n => n.src || n.href));
  for (const response of [navigation, ...await Promise.all(assets.map(url => page.request.get(url)))]) {
    const bytes = await response.body();
    const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    console.log(new URL(response.url()).pathname, blob);
  }
  console.log('Chromium', browser.version());
} finally { await browser.close(); }
