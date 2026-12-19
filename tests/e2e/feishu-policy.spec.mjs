import { test, expect } from '@playwright/test';
import { firstRunFixture, bound } from '../fixtures/first-run-browser.mjs';

const hint = '豆包个人账号可能受飞书平台限制，导致无法自动读写飞书文档。请使用飞书企业或飞书个人账号扫码。';
const policy = {code:'FEISHU_POLICY_RESTRICTED',error:'当前账号受到飞书安全策略限制。如果您使用的是豆包个人账号，建议使用原手机号创建免费的飞书个人和企业账号，切换账号后重新绑定。'};
const click = (page,name) => page.getByRole('button',{name,exact:true}).click();

test('窄窗应用登记、个人扫码和确认失败时均保留黄色提示', async ({page}) => {
  await page.setViewportSize({width:420,height:760});
  const flow = await firstRunFixture(page);
  await page.route('**/api/feishu-binding/complete', route => route.fulfill({status:409,json:policy}));
  await page.goto('/');
  await click(page,'绑定飞书');
  const dialog = page.getByRole('dialog');
  const note = dialog.getByRole('note',{name:'飞书账号使用提示'});
  await expect(dialog.getByAltText('飞书账号登录与应用绑定二维码')).toBeVisible();
  await expect(note).toContainText(hint);
  await expect(note).toHaveCSS('background-color','rgb(255, 249, 227)');
  expect(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
  flow.registration={status:'completed',appId:bound.appId};
  await expect(dialog.getByAltText('绑定飞书授权二维码')).toBeVisible();
  await expect(note).toContainText(hint);
  await click(dialog,'我已授权');
  await expect(dialog.getByRole('alert')).toHaveText(policy.error);
  await expect(note).toBeVisible();
  await expect(dialog.getByRole('alert')).toBeInViewport({ratio:1});
  await expect(dialog.getByRole('button',{name:'重新绑定飞书'})).toBeVisible();
  await expect(dialog.getByText('飞书 CLI 环境')).toHaveCount(0);
});

test('受限账号可以主动重新绑定', async ({page}) => {
  const flow = await firstRunFixture(page);
  flow.identity={bound:false,available:false,...policy};
  await page.goto('/');
  await click(page,'绑定飞书');
  await expect(page.getByRole('dialog').getByRole('alert')).toHaveText(policy.error);
  await click(page,'重新绑定飞书');
  await expect(page.getByAltText('飞书账号登录与应用绑定二维码')).toBeVisible();
  await expect(page.getByText(hint)).toBeVisible();
});

test('个人授权流程过期后隐藏旧二维码，主动刷新后可继续确认',async({page})=>{
  const flow=await firstRunFixture(page);
  let confirms=0;
  await page.route('**/api/feishu-binding/complete',route=>{
    confirms++;
    return route.fulfill({status:409,json:{code:'FEISHU_FLOW_STALE',error:'此二维码已过期'}});
  });
  await page.goto('/');
  await click(page,'绑定飞书');
  const dialog=page.getByRole('dialog');
  await expect(dialog.getByAltText('飞书账号登录与应用绑定二维码')).toBeVisible();
  flow.registration={status:'completed',appId:bound.appId};
  const qr=dialog.getByAltText('绑定飞书授权二维码');
  await expect(qr).toBeVisible();
  await click(dialog,'我已授权');
  await expect(dialog.getByText(/当前二维码已失效/)).toBeVisible();
  await expect(qr).toHaveCount(0);
  await expect(dialog.getByRole('button',{name:'我已授权'})).toHaveCount(0);
  await click(dialog,'重新获取个人授权二维码');
  await expect(qr).toBeVisible();
  await expect(dialog.getByRole('button',{name:'我已授权'})).toBeVisible();
  expect(confirms).toBe(1);
});
