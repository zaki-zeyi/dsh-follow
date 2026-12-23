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
  await page.getByRole('button',{name:'Set up weekly tracking'}).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('checkbox',{name:'All websites'})).toBeChecked();
  await expect(dialog.locator('select option').filter({hasText:'Sun'})).toHaveCount(1);
  await expect(dialog.locator('.industry-prompt')).toHaveValue(/Write in English.*weekly company report/s);
});
