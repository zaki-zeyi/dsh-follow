// Run against the isolated E2E server on port 3099 (no live accounts or writes).
import { chromium, expect } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { firstRunFixture, bound } from './first-run-browser.mjs';

const stage = process.argv[2];
if (!['before', 'after'].includes(stage)) throw new Error('Expected before or after');
const browser = await chromium.launch();
try {
  const dir = 'review-evidence/on-demand-bind';
  await mkdir(dir, { recursive: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1, colorScheme: 'light', locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce' });
  const now = Date.parse('2030-01-01T00:00:00Z');
  await page.clock.setFixedTime(new Date(now));
  const flow = await firstRunFixture(page, () => now);
  const assets = [];
  page.on('response', response => {
    if (['document','script','stylesheet'].includes(response.request().resourceType())) assets.push(response);
  });
  const shoot = async name => {
    await page.evaluate(() => document.fonts.ready);
    const png = await page.screenshot({ path: `${dir}/${name}.png`, animations:'disabled' });
    console.log(`${name}.png`, createHash('sha256').update(png).digest('hex'));
  };
  const identityRead = page.waitForResponse(r => new URL(r.url()).pathname === '/api/feishu-binding' && r.request().method() === 'GET');
  await page.goto('http://127.0.0.1:3099/');
  await identityRead;
  const nav = page.getByRole('navigation', { name: '研究空间' });
  const qr = page.getByRole('img', { name: '飞书账号登录与应用绑定二维码' });
  if (stage === 'before') {
    await expect(qr).toBeVisible(); await qr.evaluate(img => img.decode());
    await expect(nav).toHaveCount(0);
    await shoot('before');
  } else {
    const start = page.getByRole('button', {name:'启动专题追踪', exact:true});
    await expect(nav).toBeVisible(); await expect(start).toBeVisible();
    await expect(page.getByRole('heading', {name:'专题追踪',level:1,exact:true})).toBeVisible();
    await expect(page.getByRole('button',{name:'绑定飞书',exact:true})).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0); expect(flow.writes).toEqual([]);
    await shoot('after');
    await start.click(); await expect(qr).toBeVisible(); await qr.evaluate(img => img.decode());
    await shoot('after-action');
    flow.registration = {...flow.registration,status:'completed',appId:bound.appId};
    flow.identity = {...flow.identity,appId:bound.appId};
    await page.getByRole('dialog').getByRole('button',{name:'我已授权',exact:true}).click();
    const composer = page.getByRole('dialog',{name:'启动专题追踪'});
    await expect(composer.getByLabel('调研方向',{exact:true})).toBeEditable();
    await expect(composer.getByRole('checkbox',{name:'全网',exact:true})).toBeChecked();
    await shoot('after-resume');
  }
  for (const response of assets) {
    const bytes = await response.body();
    const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    console.log(new URL(response.url()).pathname, blob);
  }
  console.log('Chromium', browser.version());
} finally { await browser.close(); }
