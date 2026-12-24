import { test, expect } from '@playwright/test';

test('DSH language changes preserve an open draft and apply only to new submissions', async ({page}) => {
  await page.route('**/locale-host', route => route.fulfill({contentType:'text/html',
    body:'<iframe width="1150" height="850" src="/?embed=dsh&lang=zh"></iframe>'}));
  await page.route('**/api/topics', route => route.request().method() === 'POST'
    ? route.fulfill({status:409,json:{error:'请先绑定飞书再启动调研'}}) : route.continue());
  await page.goto('/locale-host');
  const frame = page.frameLocator('iframe');
  const change = language => page.evaluate(language => document.querySelector('iframe').contentWindow
    .postMessage({type:'industry-research:locale',language},location.origin),language);
  await frame.getByRole('button',{name:'启动主题追踪',exact:true}).click();
  const dialog = frame.getByRole('dialog');
  const draft = 'AI releases · 保留原文 {x}';
  await dialog.getByLabel('调研方向',{exact:true}).fill(draft);
  await dialog.evaluate(() => window.postMessage({type:'industry-research:locale',language:'en'},location.origin));
  await expect(dialog.getByLabel('调研方向',{exact:true})).toHaveValue(draft);
  await change('en');
  await expect(dialog).toHaveAccessibleName('Track a topic');
  await expect(dialog.getByLabel('Topic',{exact:true})).toHaveValue(draft);
  await expect(dialog.getByLabel('Task prompt preview')).toHaveValue(/Write in English.*AI releases.*All websites/s);
  await change('zh');
  await expect(dialog.getByLabel('调研方向',{exact:true})).toHaveValue(draft);
  await change('en');
  const submitted = page.waitForRequest(r => r.url().endsWith('/api/topics') && r.method() === 'POST');
  await dialog.getByRole('button',{name:'Start',exact:true}).click();
  const request = await submitted;
  expect(request.headers()['x-workbench-language']).toBe('en');
  expect(request.postDataJSON()).toEqual({question:draft,sources:['全网'],requirements:''});
  await expect(dialog.getByRole('alert')).toHaveText('Connect Feishu before starting research.');
});

test('English company schedules show localized days, source labels and defaults', async ({page}) => {
  // A plan created earlier in Chinese must keep Chinese, even in an English UI.
  // Supply a fresh plan here so the default does not depend on the other specs.
  await page.route('**/api/briefings/schedule?kind=weekly', route => route.fulfill({json:{
    kind:'weekly', available:true, enabled:false, research:{companies:[]},
  }}));
  await page.setViewportSize({width:1050,height:740});
  await page.goto('/?lang=en&view=library');
  await expect(page.locator('html')).toHaveAttribute('lang','en-US');
  await expect(page.getByRole('heading',{name:'Daily company report'})).toBeVisible();
  await expect(page.getByRole('checkbox',{name:'Enable daily tracking'})).toBeVisible();
  await expect(page.getByRole('checkbox',{name:'Enable weekly tracking'})).toBeVisible();
  await page.getByRole('button',{name:'Set up weekly tracking'}).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('checkbox',{name:'All websites'})).toBeChecked();
  await expect(dialog.locator('select option').filter({hasText:'Sun'})).toHaveCount(1);
  await expect(dialog.locator('.industry-prompt')).toHaveValue(/Write in English.*weekly company report/s);
});

test('Feishu root suggestions follow DSH language until edited and preserve an existing Chinese folder', async ({page}) => {
  let existing = false;
  await page.route('**/root-locale-host', route => route.fulfill({contentType:'text/html',
    body:'<iframe width="1150" height="850" src="/?embed=dsh&view=library&lang=en"></iframe>'}));
  await page.route('**/api/config*', async route => {
    const response = await route.fetch();
    const config = await response.json();
    const english = route.request().headers()['x-workbench-language'] === 'en';
    const feishuRoot = existing ? { rootName:'行研工作台', folderToken:'ExistingRoot' }
      : { rootName:english ? 'News Tracker' : '信息追踪平台', suggested:true };
    await route.fulfill({response, json:{...config, feishuRoot}});
  });
  const frame = page.frameLocator('iframe');
  const change = language => page.evaluate(language => document.querySelector('iframe').contentWindow
    .postMessage({type:'industry-research:locale', language}, location.origin), language);
  const open = () => frame.getByRole('button',{name:'Set Feishu root folder', exact:true}).click();
  const input = frame.locator('#feishu-root');
  const initial = page.waitForRequest(req => req.url().endsWith('/api/config'));
  await page.goto('/root-locale-host');
  expect((await initial).headers()['x-workbench-language']).toBe('en');
  await expect(frame.locator('.storage-path').first()).toContainText('Feishu Drive / News Tracker / Company Tracking / Company Profiles');
  await open();
  await expect(input).toHaveValue('News Tracker');
  await expect(frame.getByText(/^Default: “News Tracker”/)).toBeVisible();
  await change('zh');
  await expect(input).toHaveValue('信息追踪平台');
  await input.fill('我的报告');
  await change('en');
  await expect(frame.getByText(/^Default: “News Tracker”/)).toBeVisible();
  await expect(input).toHaveValue('我的报告');
  existing = true;
  await page.reload();
  await open();
  await expect(input).toHaveValue('行研工作台');
  await expect(frame.getByText(/^Default: “News Tracker”/)).toBeVisible();
});

test('English views show the expected subfolders under an existing Chinese root', async ({page}) => {
  await page.route('**/api/config*', async route => {
    const response = await route.fetch();
    await route.fulfill({response, json:{...await response.json(), feishuRoot:{rootName:'行研工作台',folderToken:'ExistingRoot'}, storagePaths:{}}});
  });
  const paths = {
    topic:'Topic Tracking', daily:'Company Tracking / Daily Reports', weekly:'Company Tracking / Weekly Reports',
    internal:'Company Tracking / Other Materials', analysis:'Company Tracking / Competitor Analysis',
  };
  for (const [view,path] of Object.entries(paths)) {
    await page.goto('/?lang=en&view=' + view);
    await expect(page.locator('.storage-path').first()).toContainText('Feishu Drive / 行研工作台 / ' + path);
  }
});
