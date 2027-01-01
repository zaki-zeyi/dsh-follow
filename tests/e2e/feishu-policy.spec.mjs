import { test, expect } from '@playwright/test';
import { firstRunFixture, bound } from '../fixtures/first-run-browser.mjs';

const policy = {code:'FEISHU_POLICY_RESTRICTED',error:'当前账号受到飞书安全策略限制。如果您使用的是豆包个人账号，建议使用原手机号创建免费的飞书个人和企业账号，切换账号后重新绑定。'};
const click = (page,name) => page.getByRole('button',{name,exact:true}).click();

test('窄窗应用登记和个人扫码时隐藏账号限制提示，确认受限后显示处理建议', async ({page}) => {
  await page.setViewportSize({width:420,height:760});
  const flow = await firstRunFixture(page);
  await page.route('**/api/feishu-binding/complete', route => route.fulfill({status:409,json:policy}));
  await page.goto('/');
  await click(page,'绑定飞书');
  const dialog = page.getByRole('dialog');
  const note = dialog.getByText(/豆包个人账号/);
  await expect(dialog.getByAltText('飞书账号登录与应用绑定二维码')).toBeVisible();
  await expect(note).toHaveCount(0);
  expect(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
  flow.registration={status:'completed',appId:bound.appId};
  await expect(dialog.getByAltText('绑定飞书授权二维码')).toBeVisible();
  await expect(note).toHaveCount(0);
  await click(dialog,'我已授权');
  await expect(dialog.getByRole('alert')).toHaveText(policy.error);
  await expect(note).toBeVisible();
  await expect(dialog.getByRole('alert')).toBeInViewport({ratio:1});
  await expect(dialog.getByRole('button',{name:'切换账号重新绑定'})).toBeVisible();
  await expect(dialog.getByText('飞书 CLI 环境')).toHaveCount(0);
});

test('受限账号可以主动重新绑定', async ({page}) => {
  const flow = await firstRunFixture(page);
  flow.identity={bound:false,available:false,...policy};
  await page.goto('/');
  await click(page,'绑定飞书');
  await expect(page.getByRole('dialog').getByRole('alert')).toHaveText(policy.error);
  await expect(page.getByText(/重复扫码无法解除账号限制/)).toBeVisible();
  await expect(page.getByRole('button',{name:'重新检查绑定'})).toHaveCount(0);
  let checks=0;
  page.on('request',r=>{if (r.method()==='GET' && r.url().endsWith('/api/feishu-binding')) checks++;});
  await click(page,'切换账号重新绑定');
  await expect(page.getByAltText('飞书账号登录与应用绑定二维码')).toBeVisible();
  expect(checks).toBe(0);
  await expect(page.getByText(/豆包个人账号/)).toHaveCount(0);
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

test('个人授权拒绝与超时分别引导补权限、原二维码再确认',async({page})=>{
  const flow=await firstRunFixture(page);
  const ids=[];
  await page.route('**/api/feishu-binding/complete',route=>{
    ids.push(route.request().postDataJSON().flowId);
    return route.fulfill({status:409,json:ids.length===1 ?
      {code:'FEISHU_APP_ACCESS_DENIED',error:'当前账号没有应用权限'} :
      {code:'FEISHU_CONFIRM_TIMEOUT',error:'确认超时，请再次确认'}});
  });
  await page.goto('/');
  await click(page,'绑定飞书');
  const dialog=page.getByRole('dialog');
  await expect(dialog.getByAltText('飞书账号登录与应用绑定二维码')).toBeVisible();
  flow.registration={status:'completed',appId:bound.appId};
  await click(dialog,'我已授权');
  await expect(dialog.getByRole('button',{name:'换有权限的账号扫码'})).toBeVisible();
  await click(dialog,'已开通权限，再次确认');
  await expect(dialog.getByRole('button',{name:'再次确认授权'})).toBeVisible();
  expect(ids.length).toBe(2);
  expect(ids[0]).toBeTruthy();
  expect(ids[1]).toBe(ids[0]);
});

test('应用登记遇到飞书安全策略限制时隐藏旧码并提供换号入口', async ({page}) => {
  const flow=await firstRunFixture(page);
  await page.goto('/');
  await click(page,'绑定飞书');
  const dialog=page.getByRole('dialog');
  const qr=dialog.getByAltText('飞书账号登录与应用绑定二维码');
  await expect(qr).toBeVisible();
  flow.registration={status:'failed',failureCode:policy.code,error:policy.error};
  await expect(dialog.getByText(/重复扫码无法解除账号限制/)).toBeVisible();
  await expect(qr).toHaveCount(0);
  await expect(dialog.getByRole('button',{name:'重新检查绑定'})).toHaveCount(0);
  await click(dialog,'切换账号重新绑定');
  await expect(qr).toBeVisible();
});

test('机器人单独受限时保留重新检查入口，不要求更换个人账号',async({page})=>{
  const flow=await firstRunFixture(page);
  flow.identity={bound:false,available:false,code:policy.code,policySource:'bot'};
  await page.goto('/');
  await click(page,'绑定飞书');
  const dialog=page.getByRole('dialog');
  await expect(dialog.getByRole('alert')).toContainText('飞书机器人身份验证受限');
  await expect(dialog.getByText(/豆包|切换账号/)).toHaveCount(0);
  flow.identity=bound;
  await click(dialog,'重新检查绑定');
  await expect(dialog.getByText(/飞书机器人身份验证受限/)).toHaveCount(0);
});

test('已确认应用遇到机器人单独受限可主动继续个人授权',async({page})=>{
  const flow=await firstRunFixture(page);
  flow.identity={bound:false,available:false,code:policy.code,policySource:'bot',appId:bound.appId,canAuthorizePersonal:true};
  await page.goto('/');
  await click(page,'绑定飞书');
  const dialog=page.getByRole('dialog');
  await click(dialog,'继续个人授权');
  await expect(dialog.getByAltText('绑定飞书授权二维码')).toBeVisible();
});

test('保存应用凭据时被拒绝会显示原阶段和权限提示',async({page})=>{
  const flow=await firstRunFixture(page);
  await page.goto('/');
  await click(page,'绑定飞书');
  const dialog=page.getByRole('dialog');
  await expect(dialog.getByAltText('飞书账号登录与应用绑定二维码')).toBeVisible();
  flow.registration={status:'failed',failureStep:'credential_storage',failureCode:policy.code,error:policy.error};
  await expect(dialog.getByRole('alert')).toContainText('保存应用凭据');
  await expect(dialog.getByText(/豆包|重复扫码无法解除/)).toHaveCount(0);
});
