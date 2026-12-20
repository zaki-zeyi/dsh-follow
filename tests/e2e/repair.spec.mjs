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
  expect(requests[0]).toEqual({type:'industry-research:repair',area:'topic',message:'读取主题网络超时',
    requestId:expect.any(String),taskId:requests[0].requestId});
  const reply = id => page.evaluate(requestId => document.querySelector('iframe').contentWindow.postMessage({
    type:'industry-research:session-result',requestId,ok:false,error:'暂时无法连接管家会话',
  },location.origin),id);
  await reply('unrelated');
  await expect(error.getByRole('button',{name:'正在连接…'})).toBeDisabled();
  await reply(requests[0].requestId);
  await expect(error).toContainText('暂时无法连接管家会话');
  await expect(repair).toBeEnabled();
  expect(await page.evaluate(() => window.requests)).toEqual(requests);
  await expect(error.getByRole('button',{name:'重试同步'})).toBeEnabled();
  await expect(error).not.toContainText(/根因|方案|PostHog|埋点/);
  await page.goto('/');
  await page.getByRole('button',{name:'主题追踪',exact:true}).click();
  await expect(page.getByRole('alert').filter({hasText:'读取主题网络超时'})).toBeVisible();
  await expect(page.getByRole('button',{name:'让AI修复'})).toHaveCount(0);
});
