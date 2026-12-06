import { test, expect } from '@playwright/test';
import QRCode from 'qrcode';

const fixtureQr = () => QRCode.toBuffer('https://example.invalid/feishu-binding-fixture', { width: 176 });
const appFlow = { transport: 'openapi', status: 'awaiting_scan', flowId: '88888888-8888-4888-8888-888888888888', authorizationUrl: 'https://example.invalid/feishu-app' };
const topBar = page => page.getByRole('main').locator('.industry-top');

test('未知旧应用的迁移要求用户明确选择更换并说明历史不会转移', async ({ page }) => {
  const posts = [];
  const status = { transport: 'openapi', appId: 'cli_legacy123', bound: false, available: true, registrationRequired: true, replacementRequired: true, error: '无法确认旧绑定所使用的应用' };
  const png = await fixtureQr();
  await page.route('**/api/feishu-monitor/events', route => route.fulfill({ json: {} }));
  await page.route('**/api/feishu-binding**', route => {
    if (route.request().method() === 'POST') posts.push({ binding: route.request().postDataJSON() });
    return route.fulfill({ json: status });
  });
  await page.route('**/api/feishu-registration**', route => {
    if (new URL(route.request().url()).pathname.includes('/qr/')) return route.fulfill({ contentType: 'image/png', body: png });
    if (route.request().method() !== 'POST') return route.fulfill({ json: { status: 'idle', transport: 'openapi' } });
    const body = route.request().postDataJSON();
    posts.push({ body, action: route.request().headers()['x-feishu-action'] });
    return body.replace === true
      ? route.fulfill({ json: appFlow })
      : route.fulfill({ status: 428, json: { code: 'FEISHU_OPENAPI_REPLACEMENT_REQUIRED', error: '无法确认旧绑定所使用的应用' } });
  });
  await page.goto('/');
  await topBar(page).getByRole('button', { name: '绑定飞书', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('alert')).toContainText('无法验证旧绑定的应用归属');
  await expect(dialog.getByRole('alert')).toContainText('不会转移');
  await expect(dialog.getByRole('img', { name: /二维码/ })).toHaveCount(0);
  expect(posts).toEqual([]);
  if (process.env.FEISHU_BINDING_MIGRATION_SCREENSHOT) await page.screenshot({ path: process.env.FEISHU_BINDING_MIGRATION_SCREENSHOT, animations: 'disabled', fullPage: true });
  await dialog.getByRole('button', { name: '更换应用', exact: true }).click();
  await expect(dialog.getByRole('img', { name: '飞书账号登录与应用绑定二维码' })).toBeVisible();
  expect(posts).toEqual([{ body: { refresh: false, replace: true }, action: 'replace' }]);
  await dialog.getByRole('button', { name: '重新获取应用绑定二维码' }).click();
  await expect.poll(() => posts).toEqual([
    { body: { refresh: false, replace: true }, action: 'replace' },
    { body: { refresh: true, replace: true }, action: 'replace' },
  ]);
});

for (const needsRegistration of [false, true]) {
  test(needsRegistration ? '迁移缺少受保护的应用凭据时直接登记原应用' : 'API 直连普通重新绑定始终使用原应用', async ({ page }) => {
    const appId = 'cli_existing123';
    const status = { transport: 'openapi', appId, appName: '原应用', userName: '测试用户', bound: !needsRegistration, available: true, registrationRequired: needsRegistration };
    const registrationPosts = [], authorizationPosts = [];
    const png = await fixtureQr();
    let registration = { status: 'idle', transport: 'openapi' };
    await page.route('**/api/feishu-monitor/events', route => route.fulfill({ json: {} }));
    await page.route('**/api/feishu-binding**', route => {
      if (route.request().method() === 'POST') authorizationPosts.push(route.request().postDataJSON());
      return route.fulfill({ json: status });
    });
    await page.route('**/api/feishu-registration**', route => {
      if (new URL(route.request().url()).pathname.includes('/qr/')) return route.fulfill({ contentType: 'image/png', body: png });
      if (route.request().method() === 'POST') {
        registrationPosts.push({ body: route.request().postDataJSON(), action: route.request().headers()['x-feishu-action'] });
        registration = { ...appFlow, appId };
      }
      if (route.request().method() === 'DELETE') registration = { status: 'idle', transport: 'openapi' };
      return route.fulfill({ json: registration });
    });
    await page.goto('/');
    await topBar(page).getByRole('button', { name: needsRegistration ? '绑定飞书' : '重新绑定', exact: true }).click();
    const dialog = page.getByRole('dialog');
    const qr = dialog.getByRole('img', { name: '飞书账号登录与应用绑定二维码' });
    await expect(dialog.getByText(/原应用.*不更换应用或账号/)).toBeVisible();
    await expect(qr).toBeVisible();
    await expect(dialog.getByText('选择已有应用', { exact: false })).toHaveCount(0);
    expect(registrationPosts).toEqual([{ body: { refresh: false }, action: needsRegistration ? 'bind' : 'rebind' }]);
    expect(authorizationPosts).toEqual([]);
    if (needsRegistration) {
      await dialog.getByRole('button', { name: '取消', exact: true }).click();
      await expect(dialog.getByRole('button', { name: '重新获取个人授权二维码' })).toHaveCount(0);
      await dialog.getByRole('button', { name: '扫码登记原应用' }).click();
      await expect(qr).toBeVisible();
      expect(registrationPosts[1]).toEqual({ body: { refresh: false }, action: 'rebind' });
      expect(authorizationPosts).toEqual([]);
    }
  });
}

test('API 直连修复等待当前应用的个人授权验证后才补发通知', async ({ page }) => {
  const appId = 'cli_existing123';
  const status = { transport: 'openapi', appId, userName: '测试用户', bound: true, available: true, registrationRequired: false };
  const registrationPosts = [], oauthPosts = [];
  const png = await fixtureQr();
  let appSaved = false, sends = 0, starts = 0, completes = 0;
  const task = { id: '77777777-7777-4777-8777-777777777777', direction: '日报 · 测试补发', status: 'ready', createdAt: '2026-11-04T01:00:00.000Z', briefing: { kind: 'daily', window: { display: '昨天' } }, publication: { status: 'published', url: 'https://example.invalid/Report' }, notification: { status: 'failed', error: '机器人缺少权限', diagnostic: { action: 'repair_bot' } } };
  const currentTask = () => ({ ...task, notification: sends > 1 ? { status: 'sent' } : task.notification });
  const flowId = () => starts === 1 ? '11111111-1111-4111-8111-111111111111' : '22222222-2222-4222-8222-222222222222';
  await page.route('**/api/briefings?kind=daily*', route => route.fulfill({ json: { items: [currentTask()] } }));
  await page.route(`**/api/briefings/${task.id}/notify`, route => { sends++; return route.fulfill({ json: currentTask() }); });
  await page.route('**/api/feishu-monitor/events', route => route.fulfill({ json: {} }));
  await page.route('**/api/feishu-registration**', route => {
    if (new URL(route.request().url()).pathname.includes('/qr/')) return route.fulfill({ contentType: 'image/png', body: png });
    if (route.request().method() === 'POST') registrationPosts.push(route.request().postDataJSON());
    return route.fulfill({ json: { ...appFlow, appId, status: appSaved ? 'completed' : 'awaiting_scan' } });
  });
  await page.route('**/api/feishu-binding**', route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (path.includes('/qr/')) return route.fulfill({ contentType: 'image/png', body: png });
    if (request.method() !== 'POST') return route.fulfill({ json: status });
    oauthPosts.push(request.postDataJSON());
    if (path.endsWith('/complete')) {
      completes++;
      return route.fulfill({ json: { ...status, appId: completes === 1 ? 'cli_other123' : appId } });
    }
    starts++;
    return route.fulfill({ json: { ...status, bound: false, flowId: flowId(), authorizationUrl: 'https://example.invalid/feishu-oauth' } });
  });
  await page.goto('/?view=daily');
  await page.getByRole('button', { name: '重试通知', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: '确认应用权限更新' })).toBeVisible();
  await expect(dialog.getByText('继续完成同一账号的个人文档授权', { exact: false })).toBeVisible();
  await expect(dialog.getByRole('img', { name: '飞书账号登录与应用绑定二维码' })).toBeVisible();
  expect(registrationPosts).toEqual([{ refresh: false, repairBot: true }]);
  expect(sends).toBe(1);
  appSaved = true;
  const personalQr = dialog.getByRole('img', { name: '绑定飞书授权二维码', exact: true });
  await expect(personalQr).toBeVisible();
  expect(sends).toBe(1);
  await dialog.getByRole('button', { name: '我已授权', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('尚未确认本次应用的个人授权');
  expect(sends).toBe(1);
  await dialog.getByRole('button', { name: '重新获取个人授权二维码' }).click();
  await expect(personalQr).toHaveAttribute('src', '/api/feishu-binding/qr/22222222-2222-4222-8222-222222222222');
  await dialog.getByRole('button', { name: '我已授权', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('飞书机器人已通知')).toBeVisible();
  expect(sends).toBe(2);
  expect(oauthPosts).toEqual([{ rebind: true }, { flowId: '11111111-1111-4111-8111-111111111111' }, { rebind: true }, { flowId: '22222222-2222-4222-8222-222222222222' }]);
});

test('release 连接界面：更换应用和重新绑定生成新流程，保存后手动确认个人授权', async ({ page }) => {
  let registration = { status: 'idle' }, serial = 0, bound = true;
  const posts = [];
  const telemetry=[];
  // Even a broken telemetry endpoint must not interrupt binding.
  await page.route('**/api/feishu-monitor/events',route=>{telemetry.push(route.request().postDataJSON());return route.fulfill({status:503,json:{error:'telemetry unavailable'}});});
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGQAAAABJRU5ErkJggg==', 'base64');
  const identity = () => ({ bound, available: true, appId: serial ? 'cli_new123' : 'cli_old123', appName: serial ? '新应用' : '原应用', userName: '测试用户' });
  await page.route('**/api/feishu-binding**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.includes('/qr/')) return route.fulfill({ contentType: 'image/png', body: png });
    if (route.request().method() === 'POST') {
      posts.push({ path, body: route.request().postDataJSON(), traceId:route.request().headers()['x-feishu-trace-id'] });
      if (path.endsWith('/complete')) { bound = true; return route.fulfill({ json: identity() }); }
      return route.fulfill({ json: { ...identity(), bound: false, flowId: '11111111-2222-4222-8222-222222222222', authorizationUrl: 'https://accounts.feishu.cn/device?code=fixture', expiresAt: new Date(Date.now() + 600000).toISOString() } });
    }
    return route.fulfill({ json: identity() });
  });
  await page.route('**/api/feishu-registration**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.includes('/qr/')) return route.fulfill({ contentType: 'image/png', body: png });
    if (route.request().method() === 'DELETE') { registration = { status: 'idle' }; return route.fulfill({ json: registration }); }
    if (route.request().method() === 'POST') {
      posts.push({ path, body: route.request().postDataJSON(), traceId:route.request().headers()['x-feishu-trace-id'] }); serial++;
      registration = { status: 'awaiting_scan', flowId: String(serial), authorizationUrl: 'https://open.feishu.cn/page/cli?user_code=fixture' };
    }
    return route.fulfill({ json: registration });
  });
  await page.goto('/');
  await page.getByRole('main').locator('.industry-top').getByRole('button', { name: '更换应用', exact: true }).click();
  await expect(page.getByRole('img', { name: '飞书账号登录与应用绑定二维码' })).toBeVisible();
  const firstQr = await page.getByRole('img', { name: '飞书账号登录与应用绑定二维码' }).getAttribute('src');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '重新绑定', exact: true }).click();
  await expect(page.getByRole('img', { name: '飞书账号登录与应用绑定二维码' })).toHaveAttribute('src', /\/2$/);
  expect(await page.getByRole('img', { name: '飞书账号登录与应用绑定二维码' }).getAttribute('src')).not.toBe(firstQr);
  bound = false; registration = { status: 'completed', appId: 'cli_new123' };
  await expect(page.getByRole('img', { name: '绑定飞书授权二维码', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '我已授权', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('status')).toHaveText('已绑定飞书：测试用户');
  expect(posts.filter(p => p.path.endsWith('/feishu-registration')).map(p => p.body)).toEqual([{ refresh: false }, { refresh: false }]);
  expect(posts.find(p => p.path.endsWith('/feishu-binding')).body).toEqual({ rebind: true });
  const registrations=posts.filter(p=>p.path.endsWith('/feishu-registration'));
  expect(registrations[0].traceId).not.toBe(registrations[1].traceId);
  expect(posts.find(p=>p.path.endsWith('/feishu-binding')).traceId).toBe(registrations[1].traceId);
  expect(posts.find(p=>p.path.endsWith('/complete')).traceId).toBe(registrations[1].traceId);
  await expect.poll(()=>telemetry.some(e=>e.event==='rendered'&&e.status==='bound'&&e.traceId===registrations[1].traceId)).toBe(true);
  await page.evaluate(()=>window.dispatchEvent(new ErrorEvent('error',{message:'SECRET'})));
  await expect.poll(()=>telemetry.some(e=>e.event==='script_error')).toBe(true);
  expect(JSON.stringify(telemetry)).not.toContain('SECRET');
  await page.screenshot({ path: 'artifacts/feishu-release-baseline.png', fullPage: true });
});
