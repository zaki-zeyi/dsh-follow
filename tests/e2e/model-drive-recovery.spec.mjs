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

for (const known of [false,true]) test('云盘目录补授权保留主题表单和幂等键，取消、权限仍缺失时不会自动提交 '+(known?'预检':'服务端发现'),async({page})=>{
  const identity={bound:true,authenticated:true,available:true,appId:'cli_fixture',openId:'ou_fixture'};
  const attempts=[], events=[];
  await page.route('**/api/drive-recovery',route=>{
    events.push(route.request().postDataJSON());
    return route.fulfill({status:204});
  });
  let ready=false;
  await page.route('**/api/feishu-binding',route=>route.fulfill({json:route.request().method()==='GET'?
    {...identity,importReady:known||ready ? ready : undefined}:{bound:false,flowId:'test-flow',authorizationUrl:'https://accounts.feishu.cn/test'}}));
  await page.route('**/api/feishu-binding/qr/*',route=>route.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/>'}));
  await page.route('**/api/feishu-binding/complete',route=>route.fulfill({json:{...identity,importReady:ready}}));
  await page.route('**/api/topics',route=>{
    if(route.request().method()!=='POST')return route.continue();
    if (ready) expect(route.request().headers()['x-drive-recovery']).toBe('verified');
    attempts.push([route.request().headers()['idempotency-key'],route.request().postDataJSON()]);
    return route.fulfill({status:ready?409:428,json:ready?{error:'手动确认提交'}:{code:'FEISHU_DRIVE_SCOPE_REQUIRED',error:'缺少目录权限'}});
  });
  await page.goto('/');
  await page.getByRole('button',{name:'主题追踪',exact:true}).click();
  await page.getByRole('button',{name:'启动主题追踪',exact:true}).click();
  const form=page.getByRole('dialog',{name:'启动主题追踪',exact:true});
  const direction=form.getByLabel('调研方向',{exact:true}), requirements=form.getByLabel('其他要求',{exact:true});
  await direction.fill('新能源产业政策');
  await requirements.fill('请列出政策原文');
  const start=form.getByRole('button',{name:'启动',exact:true});
  await start.click();
  const grant=form.getByRole('button',{name:'补充飞书目录权限'});
  await expect(grant).toBeVisible();
  await start.click();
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
  expect(attempts.length).toBe(known?0:1);
  await start.click();
  await expect(form.getByText('手动确认提交')).toBeVisible();
  expect(attempts.length).toBe(known?1:2);
  if (!known) expect(attempts[1]).toEqual(attempts[0]);
  await expect.poll(()=>events.map(x=>x.result)).toEqual(expect.arrayContaining(['blocked','started','cancelled','still_missing','verified']));
  expect(events.every(x=>x.action==='topic' && x.key===attempts[0][0])).toBe(true);
});

test('模型不存在时引导切换，原任务经显式确认才验证',async({page})=>{
  const taskId='11111111-1111-4111-8111-111111111119';
  const task={taskId,title:'不可用模型',status:'failed',error:'当前模型不存在',repairAction:'settings',
    companies:['甲','乙'],dimensions:[],createdAt:new Date().toISOString()};
  const attempts=[];
  await page.route('**/api/analysis/reports*',route=>route.fulfill({json:{reports:[],tasks:[task],syncedAt:new Date().toISOString()}}));
  await page.route('**/api/tasks/'+taskId+'/retry',route=>{
    attempts.push(route.request().postDataJSON());
    return route.fulfill({status:409,json:{code:'MODEL_CHECK_REQUIRED',error:'检查模型'}});
  });
  await page.goto('/?view=analysis');
  const button=page.locator('.analysis-report').filter({hasText:task.title}).getByRole('button',{name:/重试/});
  await button.click();
  const check=page.getByRole('dialog',{name:'请先检查模型'});
  await expect(check).toContainText('可能消耗模型额度');
  await check.getByRole('button',{name:'切换模型'}).click();
  const picker=page.getByRole('dialog',{name:'选择模型'});
  await expect(picker).toBeVisible();
  await picker.getByRole('button',{name:'取消'}).click();
  expect(attempts).toEqual([{stage:'research'}]);
  await button.click();
  await check.getByRole('button',{name:'已检查，用原任务验证'}).click();
  await expect.poll(()=>attempts.at(-1)).toEqual({stage:'research',verifyModel:true});
});

test('公司追踪在已知缺权时保留选择，补授权期间切换账号不会提交',async({page})=>{
  const identity={appId:'cli_original',openId:'ou_original',bound:true,authenticated:true,available:true,importReady:false};
  let submitted=0;
  const steps=[];
  await page.route('**/api/drive-recovery',route=>{
    steps.push(route.request().postDataJSON());
    return route.fulfill({status:204});
  });
  await page.route('**/api/industry/tasks',route=>{
    submitted++;
    return route.fulfill({status:409,json:{error:'不应提交'}});
  });
  await page.route('**/api/feishu-binding',route=>route.fulfill({json:route.request().method()==='GET'?
    identity:{bound:false,flowId:'test-flow',authorizationUrl:'https://accounts.feishu.cn/test'}}));
  await page.route('**/api/feishu-binding/qr/*',route=>route.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/>'}));
  await page.route('**/api/feishu-binding/complete',route=>route.fulfill({json:{...identity,importReady:true,openId:'ou_next'}}));
  await page.goto('/?view=library');
  await page.locator('.industry-heading').getByRole('button',{name:'启动公司追踪',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'启动公司追踪',exact:true});
  const option=dialog.getByRole('group',{name:'调研公司'}).getByRole('checkbox').first();
  await option.check();
  await dialog.getByRole('button',{name:'启动',exact:true}).click();
  await dialog.getByRole('button',{name:'补充飞书目录权限'}).click();
  await expect(option).toBeChecked();
  await page.getByRole('dialog',{name:'补充飞书目录权限'}).getByRole('button',{name:'我已授权'}).click();
  await expect.poll(()=>steps.some(x=>x.action==='company' && x.result==='scope_changed')).toBe(true);
  expect(submitted).toBe(0);
});
