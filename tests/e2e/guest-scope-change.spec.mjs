import { expect, test } from '@playwright/test';
import { bound, firstRunFixture, unbound } from '../fixtures/first-run-browser.mjs';

// A second tab or the CLI can change the active identity while the workbench is
// open. A click belonging to the first user must not act on the second user's data.
test('已打开工作台后更换飞书账号，不用新账号继续旧操作', async ({page}) => {
  const flow = await firstRunFixture(page);
  flow.identity = { ...bound, openId:'ou_firstaccount' };
  await page.goto('/');
  await expect(page.getByRole('button',{name:'管理飞书绑定 · 已绑定飞书：测试账号'})).toBeVisible();
  flow.identity = { ...bound, openId:'ou_secondaccount', userName:'另一个测试账号' };
  const start = page.getByRole('button', {name:'启动主题追踪', exact:true});
  const composer = page.getByRole('dialog', {name:'启动主题追踪', exact:true});
  await start.click();
  await expect(page.getByRole('button',{name:'管理飞书绑定 · 已绑定飞书：另一个测试账号'})).toBeVisible();
  await expect(page.getByText(/请重新选择操作/)).toBeVisible();
  await expect(composer).toHaveCount(0);
  await start.click();
  await expect(composer).toBeVisible();
  expect(flow.writes).toEqual([]);
});

test('来访时收到任务链接才显示入口，更换链接不自动读取另一会话', async ({page}) => {
  await firstRunFixture(page);
  const reads=[];
  page.on('request', request => { if (/\/api\/tasks\//.test(request.url())) reads.push(request.url()); });
  await page.goto('/');
  const link = page.getByRole('button', {name:'查看 AI 会话',exact:true});
  await expect(link).toHaveCount(0);
  await page.evaluate(() => { location.hash = '11111111-2222-4333-8444-000000000001'; });
  await link.click();
  await expect(page.getByRole('img',{name:'飞书账号登录与应用绑定二维码'})).toBeVisible();
  await page.evaluate(() => { location.hash = '11111111-2222-4333-8444-000000000002'; });
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(link).toBeVisible();
  expect(reads).toEqual([]);
});

test('二维码确认账号与最终复检账号不一致时不重放操作', async ({page}) => {
  const flow = await firstRunFixture(page);
  flow.identity = { ...unbound, appId:bound.appId };
  await page.route('**/api/feishu-binding/complete', async route => {
    flow.identity = { ...bound, openId:'ou_second', userName:'另一个测试账号' };
    await route.fulfill({json:{ ...bound, openId:'ou_first' }});
  });
  await page.goto('/');
  await page.getByRole('button', {name:'启动主题追踪',exact:true}).click();
  await page.getByRole('button',{name:'我已授权',exact:true}).click();
  await expect(page.getByRole('button',{name:'管理飞书绑定 · 已绑定飞书：另一个测试账号'})).toBeVisible();
  await expect(page.getByText(/请重新选择操作/)).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('主动更换应用后若未完成个人授权，关闭窗口不能恢复之前账号的业务读取', async ({page}) => {
  const flow = await firstRunFixture(page);
  flow.identity = bound;
  await page.goto('/');
  await page.getByRole('button', { name: /管理飞书绑定/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: '更换飞书应用', exact: true }).click();
  await expect(page.getByRole('img',{name:'飞书账号登录与应用绑定二维码'})).toBeVisible();
  flow.registration = { ...flow.registration, status:'completed', appId:'cli_other' };
  flow.identity = { ...unbound, appId:'cli_other' };
  await expect(page.getByRole('img',{name:'绑定飞书授权二维码'})).toBeVisible();
  await page.getByRole('dialog').getByRole('button',{name:'关闭飞书绑定'}).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('button',{name:'绑定飞书',exact:true})).toBeVisible();
  const reads=[];
  page.on('request', request => { if (/\/api\/(?:industry|topics|tasks|analysis)(?:\/|\?|$)/.test(request.url())) reads.push([request.method(), new URL(request.url()).pathname]); });
  await page.getByRole('navigation').getByRole('button',{name:'公司追踪',exact:true}).click();
  await expect(page.getByRole('heading',{level:1,name:'全量信息'})).toBeVisible();
  await expect.poll(() => reads).toEqual([['GET','/api/industry/shared-company-cards']]);
});
