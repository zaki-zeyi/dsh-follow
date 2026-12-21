import {test,expect} from '@playwright/test';

test('让AI修复只发送当前报错，等待期间防重，保留手动重试入口且不展示诊断字段',async ({page}) => {
  await page.route(/\/api\/topics(?:\?.*)?$/,route=>route.fulfill({status:503,json:{error:'读取主题网络超时'}}));
  await page.route('**/helper-shell',route=>route.fulfill({contentType:'text/html',body:
    '<iframe src="/?embed=dsh" width="1250" height="850"></iframe>'}));
  await page.goto('/helper-shell');
  await page.evaluate(() => {
    window.requests = [];
    window.addEventListener('message',e => {
      if (e.data?.type === 'industry-research:repair') window.requests.push(e.data);
    });
  });
  const frame = page.frameLocator('iframe');
  await frame.getByRole('button',{name:'主题追踪',exact:true}).click();
  const error = frame.getByRole('alert').filter({hasText:'读取主题网络超时'});
  const repair = error.getByRole('button',{name:'让AI修复'});
  await repair.click();
  await expect(error.getByRole('button',{name:'正在连接…'})).toBeDisabled();
  // The iframe can render its busy state before the parent receives postMessage.
  await expect.poll(() => page.evaluate(() => window.requests.length)).toBe(1);
  const requests = await page.evaluate(()=>window.requests);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toEqual({type:'industry-research:repair',area:'workbench',message:'读取主题网络超时',
    requestId:expect.any(String),taskId:requests[0].requestId});
  const reply = id => page.evaluate(requestId => document.querySelector('iframe').contentWindow.postMessage({
    type:'industry-research:session-result',requestId,ok:false,error:'暂时无法连接修复会话',
  },location.origin),id);
  await reply('unrelated');
  await expect(error.getByRole('button',{name:'正在连接…'})).toBeDisabled();
  await reply(requests[0].requestId);
  await expect(error).toContainText('暂时无法连接修复会话');
  await expect(repair).toBeEnabled();
  expect(await page.evaluate(() => window.requests)).toEqual(requests);
  await expect(error.getByRole('button',{name:'重试同步'})).toBeEnabled();
  await expect(error).not.toContainText(/根因|方案|PostHog|埋点/);
  await page.goto('/');
  await page.getByRole('button',{name:'主题追踪',exact:true}).click();
  await expect(page.getByRole('alert').filter({hasText:'读取主题网络超时'})).toBeVisible();
  await expect(page.getByRole('button',{name:'让AI修复'})).toHaveCount(0);
});

test('失败报告按模型状态分流，模型设置和限流重试不会发起 AI 修复', async ({page}) => {
  const ids = [1,2,3].map(n => '11111111-1111-4111-8111-11111111111'+n);
  const tasks = ids.map((taskId,i) => ({taskId,title:['模型异常','模型限流','报告异常'][i],
    status:'failed',error:['模型额度不足','本轮未完成','飞书保存失败'][i],repairAction:['settings','retry',undefined][i],
    companies:['甲','乙'],dimensions:[],createdAt:new Date().toISOString()}));
  await page.route('**/api/analysis/reports*',route=>route.fulfill({json:{reports:[],tasks,syncedAt:new Date().toISOString()}}));
  await page.route('**/api/tasks/'+ids[1]+'/retry',route=>route.fulfill({status:409,json:{error:'正在核对'}}));
  await page.route('**/repair-shell',route=>route.fulfill({contentType:'text/html',body:
    '<iframe src="/?embed=dsh&view=analysis" width="1250" height="850"></iframe>'}));
  await page.goto('/repair-shell');
  await page.evaluate(() => {
    window.requests = [];
    window.addEventListener('message',e => {
      if (e.data?.type === 'industry-research:repair') window.requests.push(e.data);
    });
  });
  const frame=page.frameLocator('iframe');
  const card = name => frame.locator('.analysis-report').filter({hasText:name});
  await expect(card('模型异常').getByRole('button',{name:'让AI修复'})).toHaveCount(0);
  await card('模型异常').getByRole('button',{name:'检查模型设置'}).click();
  const dialog = frame.getByRole('dialog',{name:'选择模型'});
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button',{name:'取消'}).click();
  await expect(card('模型限流').getByRole('button',{name:'让AI修复'})).toHaveCount(0);
  const retry = page.waitForRequest('**/api/tasks/'+ids[1]+'/retry');
  await card('模型限流').getByRole('button',{name:'重新尝试',exact:true}).click();
  expect((await retry).postDataJSON()).toEqual({stage:'research'});
  await expect(frame.getByText('正在核对',{exact:false}).first()).toBeVisible();
  await card('报告异常').getByRole('button',{name:'让AI修复'}).click();
  await expect.poll(()=>page.evaluate(()=>window.requests)).toEqual([
    expect.objectContaining({area:'company',reportTaskId:ids[2],message:'飞书保存失败'}),
  ]);
});

test('工作台左上角常驻蓝色入口，各窗口宽度不遮挡设置，直接打开不附带错误',async ({page})=>{
  await page.route('**/repair-home',route=>route.fulfill({contentType:'text/html',body:
    '<iframe src="/?embed=dsh" width="1250" height="850"></iframe>'}));
  await page.goto('/repair-home');
  const frame=page.frameLocator('iframe');
  const launcher=frame.getByRole('button',{name:'让AI修复问题',exact:true});
  const contact=frame.getByRole('button',{name:'联系我们',exact:true});
  for(const button of [contact,launcher]){
    await expect(button).toHaveCSS('background-color','rgb(72, 104, 178)');
    await expect(button).toHaveCSS('color','rgb(255, 255, 255)');
    await button.hover();
    await expect(button).toHaveCSS('background-color','rgb(54, 85, 147)');
  }
  for(const width of [1250,768,390,320]){
    await page.locator('iframe').evaluate((el,width)=>{el.width=width;},width);
    await expect.poll(()=>launcher.evaluate((button,width)=>{
      const top=button.closest('.industry-top');
      const box=button.getBoundingClientRect();
      const settings=top.querySelector('.industry-settings-button').getBoundingClientRect();
      return window.innerWidth===width && top.querySelector('button')===button && box.left>=0 &&
        settings.right<=width && (box.right<=settings.left || box.bottom<=settings.top);
    },width)).toBe(true);
  }
  const request=page.evaluate(()=>new Promise(resolve=>window.addEventListener('message',event=>{
    if(event.data?.type==='industry-research:repair') resolve(event.data);
  })));
  await launcher.click();
  const payload=await request;
  expect(payload).toEqual({type:'industry-research:repair',openOnly:true,
    requestId:expect.any(String),taskId:payload.requestId});
});
