import { test, expect } from '@playwright/test';
import { firstRunFixture, personal, bound } from '../fixtures/first-run-browser.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGQAAAABJRU5ErkJggg==', 'base64');
const future = () => new Date(Date.now() + 600000).toISOString();

test('已绑定后显示账号信息，更换应用与重新绑定使用独立二维码', async ({ page }) => {
  let registrationFlow = null;
  let serial = 0;
  const registrationPosts = [];
  const boundState = {
    bound: true,
    available: true,
    appId: 'cli_fixture123',
    appName: '测试行研应用',
    userName: '原飞书账号',
    notificationReady: true,
  };

  await page.route('**/api/feishu-binding**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.includes('/qr/')) return route.fulfill({ status: 200, contentType: 'image/png', body: png });
    return route.fulfill({ json: boundState });
  });

  await page.route('**/api/feishu-registration**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.includes('/qr/')) return route.fulfill({ status: 200, contentType: 'image/png', body: png });
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON();
      registrationPosts.push(body);
      serial++;
      registrationFlow = {
        flowId: `${serial}`.repeat(8) + '-2222-4222-8222-222222222222',
        status: 'awaiting_scan',
        updatingApp: false,
        authorizationUrl: `https://open.feishu.cn/page/cli?user_code=fixture-${serial}`,
        expiresAt: future(),
      };
      return route.fulfill({ json: registrationFlow });
    }
    return route.fulfill({ json: registrationFlow ?? { status: 'idle' } });
  });

  await page.goto('/');
  const entryActions = page.getByRole('main').locator('.industry-top');
  await expect(entryActions.getByRole('button', { name: '管理飞书绑定 · 已绑定飞书：原飞书账号，当前应用：测试行研应用' })).toHaveText('已绑定飞书');
  const color = await entryActions.getByRole('button', { name: '设置飞书根目录' }).evaluate(el => getComputedStyle(el).color);
  const boundButton = entryActions.getByRole('button',{name:/管理飞书绑定/});
  await expect(boundButton).toHaveCSS('color',color);
  for (const prop of ['fontSize','fontWeight']) {
    const style = locator => locator.evaluate((el,key)=>getComputedStyle(el)[key], prop);
    expect(await style(boundButton)).toBe(await style(entryActions.getByRole('button',{name:'设置飞书根目录'})));
  }
  await expect(entryActions.getByRole('button', { name: '绑定飞书', exact: true })).toHaveCount(0);
  await expect(entryActions.getByRole('button', { name: '更换应用', exact: true })).toHaveCount(0);
  await expect(entryActions.getByRole('button', { name: '重新绑定', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: /管理飞书绑定/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: '重新绑定飞书', exact: true }).click();
  await expect(page.getByText(/请用要绑定的飞书账号扫码/)).toBeVisible();
  await expect.poll(() => registrationPosts.length).toBe(1);
  expect(registrationPosts[0]).toEqual({ refresh: false });
  await expect(page.getByRole('heading', { name: '扫码登录并绑定应用', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: '打开飞书应用绑定页' })).toBeVisible();
  const rebindQr = await page.getByRole('img', { name: '飞书账号登录与应用绑定二维码' }).getAttribute('src');
  await page.screenshot({ path: 'artifacts/feishu-account-rebind.png', fullPage: true });

  await page.getByRole('button', { name: '取消', exact: true }).click();
  await expect(page.getByRole('heading', { name: '飞书绑定', exact: true })).toBeVisible();
  await expect(page.getByRole('dialog').getByRole('button', { name: '绑定飞书', exact: true })).toHaveCount(0);
  await page.getByRole('dialog').getByRole('button', { name: '更换飞书应用', exact: true }).click();
  await expect(page.getByText(/请用当前飞书账号扫码/)).toBeVisible();
  await expect.poll(() => registrationPosts.length).toBe(2);
  expect(registrationPosts[1]).toEqual({ refresh: false });
  await expect(page.getByRole('heading', { name: '扫码登录并绑定应用', exact: true })).toBeVisible();
  const replaceQr = await page.getByRole('img', { name: '飞书账号登录与应用绑定二维码' }).getAttribute('src');
  expect(replaceQr).not.toBe(rebindQr);
  await page.screenshot({ path: 'artifacts/feishu-app-replace.png', fullPage: true });
});

test('启动主题追踪才弹出二维码，应用登记完成仍须个人授权，成功后打开原配置', async ({ page }) => {
  const flow = await firstRunFixture(page);
  await page.goto('/');
  const composer = page.getByRole('dialog', { name: '启动主题追踪', exact: true });
  const dialog = page.getByRole('dialog');
  await expect(page.getByRole('navigation', { name: '研究空间' })).toBeVisible();
  await expect(dialog).toHaveCount(0);
  expect(flow.writes).toEqual([]);
  await page.getByRole('button', {name:'启动主题追踪',exact:true}).click();
  await expect(dialog.getByRole('img', { name: '飞书账号登录与应用绑定二维码' })).toBeVisible();
  expect(flow.writes).toEqual([['registration', { refresh: false }]]);
  flow.registration = { ...flow.registration, status: 'completed', appId: bound.appId };
  flow.identity = { ...flow.identity, appId: bound.appId };
  await expect(dialog.getByRole('img', { name: '绑定飞书授权二维码' })).toBeVisible();
  await expect(composer).toHaveCount(0);
  await dialog.getByRole('button', { name: '我已授权', exact: true }).click();
  await expect(composer.getByLabel('调研方向', {exact:true})).toBeEditable();
  await expect(dialog).toHaveCount(1);
  expect(flow.writes).toEqual([['registration', { refresh: false }], ['personal', {}], ['complete', { flowId: personal.flowId }]]);
});

for (const changed of [false,true]) test(`取消重新绑定后可浏览工作台，${changed ? '更换账号丢弃' : '同一账号恢复'}查询条件`, async ({page}) => {
  const flow = await firstRunFixture(page);
  flow.identity = {...bound, openId:'ou_unchanged'};
  await page.goto('/?view=library');
  await expect(page.getByRole('button',{name:'管理飞书绑定 · 已绑定飞书：测试账号'})).toBeVisible();
  const query = page.getByRole('textbox',{name:'搜索',exact:true});
  await query.fill('保留查询');
  await page.getByRole('button', { name: /管理飞书绑定/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: '重新绑定飞书', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('img',{name:'飞书账号登录与应用绑定二维码'})).toBeVisible();
  await dialog.getByRole('button',{name:'取消',exact:true}).click();
  const held = Promise.withResolvers(), release = Promise.withResolvers();
  await page.route('**/api/feishu-binding', async route => {
    held.resolve(); await release.promise; await route.fallback();
  });
  await dialog.getByRole('button',{name:'关闭飞书绑定',exact:true}).click();
  await held.promise;
  try {
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('navigation',{name:'研究空间'})).toBeVisible();
    await expect(page.getByRole('tab',{name:'公司档案',selected:true})).toBeVisible();
    await expect(page.getByRole('button',{name:'查看公司档案',exact:true})).toHaveCount(0);
    await expect(page.getByRole('tabpanel').locator('article')).toHaveCount(0);
    await expect(page.getByRole('searchbox',{name:'搜索公司名称'})).toHaveValue('');
    await expect(page.getByRole('button',{name:'管理飞书绑定 · 已绑定飞书：测试账号'})).toHaveCount(0);
    if (changed) flow.identity = {...bound, openId:'ou_other', userName:'另一账号'};
  } finally { release.resolve(); }
  await expect(page.getByRole('button',{name:`管理飞书绑定 · 已绑定飞书：${flow.identity.userName}`})).toBeVisible();
  await expect(page.getByRole('heading',{name:'公司档案',level:1})).toBeVisible();
  await expect(query).toHaveValue(changed ? '' : '保留查询');
});

test('应用登记轮询短暂失败后，新状态到达会清除旧错误提示', async ({ page }) => {
  let polls = 0;
  const awaiting = {
    flowId: '77777777-7777-4777-8777-777777777777',
    status: 'awaiting_scan',
    updatingApp: false,
    authorizationUrl: 'https://open.feishu.cn/page/cli?user_code=retry',
    expiresAt: future(),
  };
  await page.route('**/api/feishu-binding**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.includes('/qr/')) return route.fulfill({ status: 200, contentType: 'image/png', body: png });
    return route.fulfill({ json: { ...bound, appId: 'cli_pollretry123', appName: '重试测试应用' } });
  });
  await page.route('**/api/feishu-registration**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.includes('/qr/')) return route.fulfill({ status: 200, contentType: 'image/png', body: png });
    if (route.request().method() === 'POST') return route.fulfill({ json: awaiting });
    polls++;
    if (polls === 1) return route.fulfill({ status: 503, json: { error: '轮询暂时失败' } });
    return route.fulfill({ json: awaiting });
  });

  await page.goto('/');
  await page.getByRole('button', { name: /管理飞书绑定/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: '更换飞书应用', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('轮询暂时失败');
  await expect(page.getByRole('alert')).toHaveCount(0, { timeout: 5000 });
  await expect(page.getByRole('img', { name: '飞书账号登录与应用绑定二维码' })).toBeVisible();
});

test('应用登记完成后生成个人授权二维码，手动确认后完成绑定', async ({ page }) => {
  let registrationCompleted = false;
  let bindingMode = 'bound';
  const bindingPosts = [];
  const boundState = {
    bound: true,
    available: true,
    appId: 'cli_fixture123',
    appName: '测试行研应用',
    userName: '原飞书账号',
    notificationReady: true,
  };
  const authorizationState = {
    bound: false,
    available: true,
    appId: 'cli_next123',
    appName: '新行研应用',
    flowId: '33333333-3333-4333-8333-333333333333',
    authorizationUrl: 'https://accounts.feishu.cn/device?code=fixture',
    expiresAt: future(),
    autoCompleting: true,
  };
  const registrationFlow = {
    flowId: '22222222-2222-4222-8222-222222222222',
    status: 'awaiting_scan',
    updatingApp: false,
    authorizationUrl: 'https://open.feishu.cn/page/cli?user_code=fixture',
    expiresAt: future(),
  };

  await page.route('**/api/feishu-binding**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.includes('/qr/')) return route.fulfill({ status: 200, contentType: 'image/png', body: png });
    if (route.request().method() === 'POST' && url.pathname === '/api/feishu-binding') {
      bindingPosts.push(route.request().postDataJSON());
      bindingMode = 'authorizing';
      return route.fulfill({ json: authorizationState });
    }
    return route.fulfill({ json: bindingMode === 'bound' ? boundState : authorizationState });
  });

  await page.route('**/api/feishu-registration**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.includes('/qr/')) return route.fulfill({ status: 200, contentType: 'image/png', body: png });
    if (route.request().method() === 'POST') return route.fulfill({ json: registrationFlow });
    return route.fulfill({ json: { ...registrationFlow, status: registrationCompleted ? 'completed' : 'awaiting_scan' } });
  });

  await page.goto('/');
  await page.getByRole('button', { name: /管理飞书绑定/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: '重新绑定飞书', exact: true }).click();
  await expect(page.getByRole('img', { name: '飞书账号登录与应用绑定二维码' })).toBeVisible();

  registrationCompleted = true;
  await expect.poll(() => bindingPosts.length).toBe(1);
  expect(bindingPosts[0]).toEqual({ rebind: true });
  await expect(page.getByRole('img', { name: '绑定飞书授权二维码' })).toBeVisible();
  await expect(page.getByRole('dialog')).toContainText('点击“我已授权”');
  bindingMode = 'bound';
  await page.getByRole('button',{name:'我已授权',exact:true}).click();
  await expect(page.getByRole('dialog')).toContainText('已绑定：原飞书账号 - 测试行研应用');
  await expect(page.getByRole('dialog').getByRole('button', { name: '更换飞书应用', exact: true })).toBeVisible();
  await expect(page.getByRole('dialog').getByRole('button', { name: '重新绑定飞书', exact: true })).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: '完成', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('已有应用直接恢复个人授权，不强制换绑或自动交换 device code', async ({ page }) => {
  const flow = await firstRunFixture(page);
  // status() reports the app; start({}) reuses the server's pending personal flow.
  flow.identity = { ...flow.identity, appId: personal.appId };
  await page.goto('/');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('button', {name:'绑定飞书',exact:true}).click();
  await expect(page.getByRole('img', { name: '绑定飞书授权二维码' })).toBeVisible();
  await expect(page.getByRole('button', { name: '我已授权', exact: true })).toBeEnabled();
  expect(flow.writes).toEqual([['personal', {}]]);
});

test('个人授权二维码生成失败后可重试，失败时不执行所选操作', async ({ page }) => {
  const flow = await firstRunFixture(page);
  flow.identity = { ...flow.identity, appId: personal.appId };
  const starts = [];
  await page.route('**/api/feishu-binding', route => {
    if (route.request().method() !== 'POST') return route.fallback();
    starts.push(route.request().postDataJSON());
    return starts.length === 1
      ? route.fulfill({ status: 503, json: { error: '无法发起飞书绑定，请检查网络后重试' } })
      : route.fulfill({ json: personal });
  });
  await page.goto('/');
  await page.getByRole('button', {name:'启动主题追踪',exact:true}).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('无法发起飞书绑定');
  await expect(page.getByRole('dialog',{name:'启动主题追踪'})).toHaveCount(0);
  await page.getByRole('dialog').getByRole('button', { name: '重新获取个人授权二维码', exact:true }).click();
  await expect(page.getByRole('img', { name: '绑定飞书授权二维码' })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(starts).toHaveLength(2);
  expect(flow.writes).toEqual([]);
});

test('保存失败保留错误，用户重新获取应用二维码后产生新流程',async({page})=>{
 const posts=[];const failure={status:'failed',flowId:'99999999-9999-4999-8999-999999999999',error:'本机保存失败'};
 const next={status:'awaiting_scan',flowId:'88888888-8888-4888-8888-888888888888',authorizationUrl:'https://open.feishu.cn/page/cli?user_code=retry',expiresAt:future()};
 await page.route('**/api/feishu-registration**',route=>{if(route.request().url().includes('/qr/'))return route.fulfill({contentType:'image/png',body:png});if(route.request().method()==='POST')posts.push(route.request().postDataJSON());return route.fulfill({json:posts.length>1?next:failure});});
 await page.route('**/api/feishu-binding',route=>route.fulfill({json:{bound:true,available:true,appId:'cli_fixture123',userName:'原账号'}}));
 await page.goto('/');await page.getByRole('button', { name: /管理飞书绑定/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: '更换飞书应用', exact: true }).click();await expect(page.getByRole('alert')).toContainText('本机保存失败');await page.getByRole('button',{name:'重新获取应用绑定二维码',exact:true}).click();await expect(page.getByRole('img',{name:'飞书账号登录与应用绑定二维码',exact:true})).toBeVisible();await expect(page.getByRole('alert')).toHaveCount(0);expect(posts).toEqual([{refresh:false},{refresh:true}]);
});

test('更换应用直接进入应用登记，登记前不自动发起个人授权',async({page})=>{
 let personalPosts=0,registrations=0;
 await page.route('**/api/feishu-binding',route=>{if(route.request().method()==='POST')personalPosts++;return route.fulfill({json:{bound:true,available:true,appId:'cli_old123',userName:'原账号'}});});
 await page.route('**/api/feishu-registration**',route=>{if(route.request().url().includes('/qr/'))return route.fulfill({contentType:'image/png',body:png});if(route.request().method()==='POST')registrations++;return route.fulfill({json:{status:'awaiting_scan',flowId:'77777777-7777-4777-8777-777777777777',authorizationUrl:'https://open.feishu.cn/page/cli?user_code=replace',expiresAt:future()}});});
 await page.goto('/');await page.getByRole('button', { name: /管理飞书绑定/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: '更换飞书应用', exact: true }).click();await expect(page.getByRole('heading',{name:'扫码登录并绑定应用',exact:true})).toBeVisible();await expect(page.getByRole('img',{name:'飞书账号登录与应用绑定二维码',exact:true})).toBeVisible();expect(registrations).toBe(1);expect(personalPosts).toBe(0);
});

test('飞书消息连接和恢复记录限绑定弹窗内显示', async ({ page }) => {
  await page.route('**/api/feishu-binding', route => route.fulfill({ json: {
    bound: true, available: true, canRepairPrivateChat: true, appId: 'cli_sample', userName: '测试用户',
  } }));
  const disconnectedAt = Date.now() - 13000;
  let recovered = false;
  await page.route('**/api/feishu-binding/connection', route => route.fulfill({ json: {
    state: recovered ? 'connected' : 'reconnecting', disconnectedAt, reason: 'ws_1006',
    ...(recovered ? { restoredAt: disconnectedAt + 13000, durationMs: 13000 } : {}),
  } }));
  await page.goto('/');
  const panel = page.getByRole('region', { name: '消息连接' });
  await expect(panel).toHaveCount(0);
  await page.locator('.industry-top').getByRole('button', { name: /管理飞书绑定/ }).click();
  await expect(panel).toContainText('重连中');
  await expect(panel).toContainText('1006');
  recovered = true;
  await expect(panel).toContainText('已连接', { timeout: 10000 });
  await expect(panel).toContainText('耗时 13 秒');
  await page.getByRole('dialog').getByRole('button', { name: '完成', exact: true }).click();
  await expect(panel).toHaveCount(0);
});
