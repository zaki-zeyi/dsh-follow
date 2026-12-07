import { test, expect } from '@playwright/test';
import { firstRunFixture, bound, registration } from '../fixtures/first-run-browser.mjs';

const nav = page => page.getByRole('navigation', { name: '研究空间', includeHidden: true });
const businessPaths = /^\/api\/(?:industry|topics|tasks|briefings|analysis|internal-materials)(?:\/|$)/;

// Record even transient mounts: a workbench briefly covered by a loading overlay is a leak.
async function watchBusiness(page) {
  const requests = [];
  page.on('request', req => { const path = new URL(req.url()).pathname; if (businessPaths.test(path)) requests.push(path); });
  await page.addInitScript(() => {
    window.businessMounts = [];
    const selector = 'nav[aria-label="研究空间"], .industry-top, .industry-main';
    new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes) {
        if (node.nodeType === 1 && (node.matches(selector) || node.querySelector(selector))) window.businessMounts.push(node.nodeName);
      }
    }).observe(document, { childList: true, subtree: true });
  });
  return async () => {
    await expect(nav(page)).toHaveCount(0);
    expect(await page.evaluate(() => window.businessMounts)).toEqual([]);
    expect(requests).toEqual([]);
  };
}

// Hold each inbound response until the browser has displayed the waiting state.
async function hold(page, path) {
  const arrived = Promise.withResolvers(), release = Promise.withResolvers();
  await page.route(`**/api/${path}`, async route => {
    arrived.resolve();
    await release.promise;
    return route.fallback();
  });
  return { arrived: arrived.promise, release: release.resolve };
}

test('深链等待配置和绑定状态时没有工作台闪现或后台读取，已绑定直接进入', async ({ page }) => {
  const flow = await firstRunFixture(page);
  flow.identity = bound;
  const clean = await watchBusiness(page);
  const config = await hold(page, 'config'), binding = await hold(page, 'feishu-binding');
  await page.goto('/?view=library');
  await config.arrived;
  await clean();
  config.release();
  await binding.arrived;
  await clean();
  binding.release();
  await expect(nav(page)).toBeVisible();
  await expect(page.getByRole('heading', { name: '全量信息', exact: true, level: 1 })).toBeVisible();
  expect(flow.writes).toEqual([]);
});

for (const [phase, path, payload, status] of [
  ['配置读取失败', 'config', { error: '配置读取失败' }, 503],
  ['配置缺少模式', 'config', {}, 200],
  ['绑定读取失败', 'feishu-binding', { error: '绑定读取失败' }, 503],
  ['绑定返回不可用', 'feishu-binding', { bound: false, available: false, code: 'LARK_NETWORK_UNAVAILABLE', error: '暂时无法验证飞书授权' }, 200],
]) test(`${phase}时保持门禁，可安全重试`, async ({ page }) => {
  const clean = await watchBusiness(page);
  const flow = await firstRunFixture(page);
  flow.identity = bound;
  const cliCalls = [];
  page.on('request', r => { if (new URL(r.url()).pathname === '/api/feishu-cli' && r.method() === 'POST') cliCalls.push(r.method()); });
  let failed = true;
  await page.route(`**/api/${path}`, route => failed ? route.fulfill({ status, json: payload }) : route.fallback());
  await page.goto('/');
  await expect(page.getByRole('alert')).toBeVisible();
  await clean();
  expect(cliCalls).toEqual([]);
  expect(flow.writes).toEqual([]);
  failed = false;
  await page.getByRole('button', { name: '重新检查绑定', exact: true }).click();
  await expect(nav(page)).toBeVisible();
  expect(flow.writes).toEqual([]);
});

test('已有应用不匹配时必须用户明确选择更换应用，不自动重新登记', async ({ page }) => {
  const flow = await firstRunFixture(page);
  flow.identity = { bound: false, available: false, code: 'APP_MISMATCH_OR_MISSING', error: '返回的应用与所选应用不一致' };
  const clean = await watchBusiness(page);
  await page.goto('/');
  await expect(page.getByRole('alert')).toContainText('与所选应用不一致');
  await clean();
  expect(flow.writes).toEqual([]);
  await page.getByRole('button', { name: '更换应用', exact: true }).click();
  await expect(page.getByRole('img', { name: '飞书账号登录与应用绑定二维码' })).toBeVisible();
  expect(flow.writes).toEqual([['registration', { refresh: false }]]);
  await clean();
});

test('刷新页面恢复待扫的应用二维码，不重新生成', async ({ page }) => {
  const flow = await firstRunFixture(page);
  flow.registration = registration;
  const clean = await watchBusiness(page);
  await page.goto('/');
  const qr = page.getByRole('img', { name: '飞书账号登录与应用绑定二维码' });
  await expect(qr).toHaveAttribute('src', `/api/feishu-registration/qr/${registration.flowId}`);
  await page.reload();
  await expect(qr).toHaveAttribute('src', `/api/feishu-registration/qr/${registration.flowId}`);
  await clean();
  expect(flow.writes).toEqual([]);
});

test('应用绑定启动失败后保留错误直到手动重试，空闲轮询不会抹除原因', async ({ page }) => {
  const flow = await firstRunFixture(page);
  const clean = await watchBusiness(page);
  const posts = [];
  await page.clock.install();
  await page.route('**/api/feishu-registration', route => {
    if (route.request().method() === 'POST') {
      posts.push(route.request().postDataJSON());
      if (posts.length === 1) return route.fulfill({ status: 503, json: { error: '无法创建应用绑定流程' } });
    }
    return route.fallback();
  });
  await page.goto('/');
  const alert = page.getByRole('alert');
  await expect(alert).toContainText('无法创建应用绑定流程');
  // Deterministically cross several polling intervals without sleeping in real time.
  await page.clock.runFor(3500);
  await expect(alert).toContainText('无法创建应用绑定流程');
  expect(posts).toEqual([{ refresh: false }]);
  await page.getByRole('button', { name: '重新获取应用绑定二维码' }).click();
  await expect(page.getByRole('img', { name: '飞书账号登录与应用绑定二维码' })).toBeVisible();
  await expect(alert).toHaveCount(0);
  await clean();
  expect(posts).toEqual([{ refresh: false }, { refresh: true }]);
  expect(flow.writes).toEqual([['registration', { refresh: true }]]);
});

test('应用二维码图片读取失败时只重载同一个二维码，不生成新流程', async ({ page }) => {
  const flow = await firstRunFixture(page);
  const clean = await watchBusiness(page);
  const urls = [];
  await page.route('**/api/feishu-registration/qr/**', route => {
    urls.push(new URL(route.request().url()));
    return urls.length === 1 ? route.fulfill({ status: 503, body: '' }) : route.fallback();
  });
  await page.goto('/');
  await expect(page.getByRole('alert')).toContainText('二维码未能加载');
  await page.getByRole('button', { name: '重试加载二维码', exact: true }).click();
  const qr = page.getByRole('img', { name: '飞书账号登录与应用绑定二维码' });
  await expect.poll(() => qr.evaluate(img => img.complete && img.naturalWidth > 0)).toBe(true);
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(urls.map(u => u.pathname)).toEqual(Array(2).fill(`/api/feishu-registration/qr/${registration.flowId}`));
  expect(flow.writes).toEqual([['registration', { refresh: false }]]);
  await clean();
});

test('自动补装缺失 CLI 后必须重新检查已绑定身份，不发起任何扫码流程', async ({ page }) => {
  const flow = await firstRunFixture(page);
  const clean = await watchBusiness(page);
  let identityReads = 0;
  const cli = [], arrived = Promise.withResolvers(), finish = Promise.withResolvers();
  const missing = { status: 'missing', code: 'LARK_CLI_NOT_FOUND', autoInstallEligible: true };
  await page.route('**/api/feishu-binding', route => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill({ json: ++identityReads === 1 ? { bound: false, available: false, code: missing.code, error: '未找到飞书 CLI' } : bound });
  });
  await page.route('**/api/feishu-cli', async route => {
    if (route.request().method() === 'GET') { cli.push('GET'); return route.fulfill({ json: missing }); }
    cli.push(route.request().postDataJSON());
    arrived.resolve(); await finish.promise;
    return route.fulfill({ json: { status: 'ready', version: '1.2.3' } });
  });
  await page.goto('/');
  await arrived.promise;
  await clean();
  finish.resolve();
  await expect(nav(page)).toBeVisible();
  expect(identityReads).toBeGreaterThanOrEqual(2);
  expect(cli).toEqual(['GET', {}]);
  expect(flow.writes).toEqual([]);
});
