import { test, expect } from '@playwright/test';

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
  await page.getByRole('button', { name: /管理飞书绑定/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: '更换飞书应用', exact: true }).click();
  await expect(page.getByRole('img', { name: '飞书账号登录与应用绑定二维码' })).toBeVisible();
  const firstQr = await page.getByRole('img', { name: '飞书账号登录与应用绑定二维码' }).getAttribute('src');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '重新绑定飞书', exact: true }).click();
  await expect(page.getByRole('img', { name: '飞书账号登录与应用绑定二维码' })).toHaveAttribute('src', /\/2$/);
  expect(await page.getByRole('img', { name: '飞书账号登录与应用绑定二维码' }).getAttribute('src')).not.toBe(firstQr);
  bound = false; registration = { status: 'completed', appId: 'cli_new123' };
  await expect(page.getByRole('img', { name: '绑定飞书授权二维码', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '我已授权', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('status')).toContainText('已绑定：测试用户 - ');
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

test('补充当前应用的 Agent 私聊权限不启动重新绑定或个人授权', async ({ page }) => {
  const appId = 'cli_fixture123';
  const binding = { bound: true, available: true, appId, appName: '验收机器人', userName: '验收用户', canRepairPrivateChat: true };
  const posts = [], personalPosts = [];
  let registration = { status: 'idle' };
  await page.route('**/api/feishu-binding**', route => {
    if (route.request().method() === 'POST') personalPosts.push(route.request().url());
    return route.fulfill({ json: binding });
  });
  await page.route('**/api/feishu-registration**', route => {
    if (new URL(route.request().url()).pathname.includes('/qr/')) return route.fulfill({ status: 204 });
    if (route.request().method() === 'DELETE') registration = { status: 'idle' };
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON();
      posts.push(body);
      registration = body.repairPrivateReports
        ? { status: 'awaiting_scan', appId, updatingApp: true, flowId: 'fixture', authorizationUrl: 'https://open.feishu.cn/page/launcher?user_code=fixture' }
        : { status: 'initializing' };
    }
    return route.fulfill({ json: registration });
  });
  await page.goto('/');
  await page.locator('.industry-top').getByRole('button', { name: /管理飞书绑定/ }).click();
  const settings = page.getByRole('dialog', { name: '飞书绑定', exact: true });
  await expect(settings.getByText('已绑定：验收用户 - ')).toBeVisible();
  await expect(settings.getByText(/Agent 私聊|补充私聊权限/)).toHaveCount(0);
  expect(posts).toEqual([]);
  await settings.getByRole('button', { name: '完成', exact: true }).click();
  binding.privateChatPermissionMissing = true;
  await page.getByRole('button', { name: /管理飞书绑定/ }).click();
  await settings.getByRole('button', { name: '补充私聊权限', exact: true }).click();
  const repair = page.getByRole('dialog', { name: '补充 Agent 私聊权限' });
  await expect(repair.getByText(/用原绑定账号扫码/)).toBeVisible();
  await expect(repair.getByRole('link', { name: '打开飞书应用绑定页' })).toBeVisible();
  registration = { status: 'completed', appId };
  await expect(settings.getByText('已绑定：验收用户 - ')).toBeVisible();
  await expect(settings.getByText(/已提交私聊权限更新/)).toBeVisible();
  await expect(settings.getByRole('button', { name: '补充私聊权限' })).toHaveCount(0);
  expect(posts).toEqual([{ refresh: false, repairPrivateReports: true }]);
  expect(personalPosts).toEqual([]);
});
