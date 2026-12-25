import { test, expect } from '@playwright/test';

test('检查鉴权后显式恢复，限流时只显示等待时间与切换入口', async ({page}) => {
  const id='7a89bda8-f59f-46ed-97ae-235889c80d91';
  let pause={reason:'authentication',id}, confirmations=0;
  const status=()=>({available:true,selection:null,groups:[{id:'provider',name:'测试',models:[{id:'example',name:'示例'}]}],pause});
  await page.route('**/api/workbench-model**', async route=>{
    if (route.request().url().endsWith('/resume')) {
      expect(route.request().postDataJSON()).toEqual({id});
      confirmations++;
      pause=undefined;
    }
    await route.fulfill({json:status()});
  });
  await page.goto('/');
  await page.getByRole('button',{name:'检查模型设置',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'选择模型'});
  await dialog.getByRole('button',{name:'已检查配置，恢复调研'}).click();
  await expect(dialog).toHaveCount(0);
  expect(confirmations).toBe(1);
  await expect(page.getByText(/模型连续鉴权失败/)).toHaveCount(0);
  pause={reason:'rate_limit',retryAt:Date.now()+300000};
  await page.reload();
  await expect(page.getByRole('alert').getByText(/模型限流，新调研暂停至/)).toBeVisible();
  await page.getByRole('button',{name:'切换模型',exact:true}).click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button',{name:'已检查配置，恢复调研'})).toHaveCount(0);
});

test('云盘目录补授权保留主题表单和幂等键，取消、权限仍缺失时不会自动提交',async({page})=>{
  const identity={bound:true,authenticated:true,available:true,appId:'cli_fixture',openId:'ou_fixture'};
  const attempts=[],sharing=[];
  let ready=false;
  await page.route('**/api/feishu-binding',route=>route.fulfill({json:route.request().method()==='GET'?
    {...identity,importReady:ready}:{bound:false,flowId:'test-flow',authorizationUrl:'https://accounts.feishu.cn/test'}}));
  await page.route('**/api/feishu-binding/qr/*',route=>route.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/>'}));
  await page.route('**/api/feishu-binding/complete',route=>route.fulfill({json:{...identity,importReady:ready}}));
  await page.route('**/api/topics',route=>{
    if(route.request().method()!=='POST')return route.continue();
    sharing.push(route.request().headers()['x-share-research']);
    attempts.push([route.request().headers()['idempotency-key'],route.request().postDataJSON()]);
    return route.fulfill({status:ready?409:428,json:ready?{error:'手动确认提交'}:{code:'FEISHU_DRIVE_SCOPE_REQUIRED',error:'缺少目录权限'}});
  });
  await page.goto('/');
  await page.getByRole('button',{name:'主题追踪',exact:true}).click();
  await page.getByRole('button',{name:'启动主题追踪',exact:true}).click();
  const form=page.getByRole('dialog',{name:'启动主题追踪',exact:true});
  const share=form.getByRole('checkbox',{name:/分享本次调研需求/});
  await expect(share).not.toBeChecked();
  const direction=form.getByLabel('调研方向',{exact:true}), requirements=form.getByLabel('其他要求',{exact:true});
  await direction.fill('新能源产业政策');
  await requirements.fill('请列出政策原文');
  const start=form.getByRole('button',{name:'启动',exact:true});
  await start.click();
  const grant=form.getByRole('button',{name:'补充飞书目录权限'});
  await grant.click();
  const qr=page.getByRole('dialog',{name:'补充飞书目录权限'});
  await expect(qr.getByRole('button',{name:'我已授权'})).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(qr).toHaveCount(0);
  await grant.click();
  await qr.getByRole('button',{name:'我已授权'}).click();
  await expect(qr.getByRole('alert')).toContainText('仍缺少云盘目录读取权限');
  ready=true;
  await qr.getByRole('button',{name:'重新获取个人授权二维码'}).click();
  await qr.getByRole('button',{name:'我已授权'}).click();
  await expect(qr).toHaveCount(0);
  await expect(direction).toHaveValue('新能源产业政策');
  await expect(requirements).toHaveValue('请列出政策原文');
  expect(attempts.length).toBe(1);
  await share.check();
  await start.click();
  await expect(form.getByText('手动确认提交')).toBeVisible();
  expect(sharing).toEqual([undefined,'v1']);
  expect(attempts[1]).toEqual(attempts[0]);
});
