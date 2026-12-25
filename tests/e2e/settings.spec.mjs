import { test, expect } from '@playwright/test';
import { createServer } from 'node:http';

const workbench = 'http://127.0.0.1:3099';

async function expectVersionOnly(view, version) {
  await expect(view.getByRole('tab', { name: '版本信息' })).toHaveAttribute('aria-selected', 'true');
  await expect(view.locator('.settings-version-number')).toHaveText(version);
  await expect(view.getByText('通过 npm 安装的用户，可在 DSH「插件 → 已安装」中打开本插件的详情页更新。')).toBeVisible();
  await expect(view.getByText('如需更新，请前往 DSH「插件 → 发现」。')).toHaveCount(0);
  await expect(view.getByRole('button', { name: /检查更新|更新到|安装已校验版本/ })).toHaveCount(0);
  await expect(view.getByRole('checkbox', { name: '空闲时自动更新' })).toHaveCount(0);
}

test('工作台设置显示运行版本与原生更新指引，平台日志仅提供运行日志和飞书连接监测', async ({ page, request }) => {
  const { version } = await (await request.get('/api/health')).json();
  await page.goto('/');
  await page.locator('.industry-top').getByRole('button', { name: '设置', exact: true }).click();
  await expectVersionOnly(page, version);
  await page.getByRole('tab', { name: '平台日志' }).click();
  await expect(page.getByRole('tab', { name: '运行日志' })).toBeVisible();
  await expect(page.getByRole('tab', { name: '飞书连接监测' })).toBeVisible();
  await expect(page.getByRole('tab', { name: '更新日志' })).toHaveCount(0);
});

test('嵌入宿主时只读工作台版本，不请求任何插件更新接口', async ({ page, request }) => {
  const { version } = await (await request.get('/api/health')).json();
  const server = createServer((_request, response) => response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`
    <script>
      window.updateMessages = [];
      window.addEventListener('message', event => {
        if (event.data?.type?.includes('update')) window.updateMessages.push(event.data.type);
      });
    </script>
    <iframe title="资讯追踪平台" style="width:100%;height:850px" src="${workbench}/?embed=dsh&amp;hostOrigin=${host}&amp;view=settings"></iframe>`));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const host = `http://127.0.0.1:${server.address().port}`;
  const calls = [];
  page.on('request', request => { if (/\/(?:api\/plugin-update|industry-research\/(?:official-update|update))\b/.test(request.url())) calls.push(request.url()); });
  try {
    await page.goto(host);
    const frame = page.frameLocator('iframe[title="资讯追踪平台"]');
    await expectVersionOnly(frame, version);
    expect(calls).toEqual([]);
    expect(await page.evaluate(() => window.updateMessages)).toEqual([]);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('版本下方展示随插件打包的 QQ 群与客服微信二维码，窄屏不溢出', async ({ page }) => {
  await page.goto('/?view=settings');
  const feedback = page.getByRole('region', { name: '问题反馈与交流' });
  await expect(feedback).toBeVisible();
  for (const [name, file] of [['QQ 群', 'qq-group'], ['客服微信', 'wechat-support']]) {
    const img = feedback.getByRole('img', { name: new RegExp(name + '.*二维码') });
    await expect(img).toBeVisible();
    await expect(img).toHaveAttribute('src', new RegExp('^/assets/' + file + '-.*jpg$'));
    await expect.poll(() => img.evaluate(node => node.naturalWidth)).toBeGreaterThan(500);
  }
  await page.screenshot({ path: 'artifacts/version-feedback.png', fullPage: true });
  await page.setViewportSize({ width: 420, height: 840 });
  expect(await feedback.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await page.getByRole('tab', { name: '平台日志' }).click();
  await expect(feedback).toHaveCount(0);
});

test('PRD10605 联系我们直达反馈区，平台日志及窄屏也能键盘进入', async ({page}) => {
  await page.goto('/?view=topic');
  const contact = page.getByRole('button', {name:'联系我们',exact:true});
  const feedback = page.getByRole('region', {name:'问题反馈与交流'});
  await expect(contact).toBeVisible();
  await expect(page.locator('.industry-side-bottom small + .industry-contact:last-child')).toBeVisible();
  // The initial account check can remount the sidebar between visibility and layout.
  await expect(async () => {
    const bounds = await contact.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds.width).toBeLessThanOrEqual(100);
    expect(bounds.height).toBeLessThanOrEqual(32);
    expect(page.viewportSize().height - bounds.y - bounds.height).toBeLessThanOrEqual(24);
  }).toPass({timeout:5000});
  await contact.click();
  await expect(feedback).toBeFocused();
  await expect(feedback.getByRole('img')).toHaveCount(2);
  await page.getByRole('tab',{name:'平台日志'}).click();
  await page.setViewportSize({width:480,height:600});
  await expect(contact).toBeInViewport();
  await contact.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('tab',{name:'版本信息'})).toHaveAttribute('aria-selected','true');
  await expect(feedback).toBeFocused();
  await expect(feedback.getByRole('heading')).toBeInViewport();
  await contact.click();
  await expect(feedback).toBeFocused();
  await expect(page.locator('body')).toHaveJSProperty('scrollWidth',480);
});

test('新安装首次提示预选分享，明确确认、升级静默和设置关闭',async({page})=>{
  const state={available:true,prompt:true,enabled:false};
  const choices=[];
  await page.route('**/api/research-sharing',async route=>{
    if(route.request().method()==='PUT'){
      const choice=route.request().postDataJSON();
      choices.push(choice);
      state.enabled=choice.enabled;
      state.prompt=false;
    }
    await route.fulfill({json:state});
  });
  await page.goto('/');
  const dialog=page.getByRole('dialog',{name:'调研需求分享'});
  await expect(dialog.getByRole('checkbox')).toBeChecked();
  await expect(dialog).toContainText('自动过滤常见敏感信息');
  expect(choices).toEqual([]);
  await dialog.getByRole('button',{name:'同意并开启分享'}).click();
  await expect(dialog).toHaveCount(0);
  expect(choices).toEqual([{enabled:true,firstOpen:true,consent:'v2'}]);
  await page.reload();
  await page.getByRole('button',{name:'设置',exact:true}).click();
  const share=page.getByRole('checkbox',{name:'分享今后的调研需求'});
  await expect(share).toBeChecked();
  await expect(dialog).toHaveCount(0);
  await share.uncheck();
  await expect(share).toBeEnabled();
  await expect(share).not.toBeChecked();
  expect(choices.at(-1)).toEqual({enabled:false,firstOpen:false,consent:'v2'});
});

test('首次打开按 Esc 拒绝分享，重新打开不再弹窗',async({page})=>{
  let choice;
  await page.route('**/api/research-sharing',async route=>{
    if(route.request().method()==='PUT') choice=route.request().postDataJSON();
    await route.fulfill({json:{available:true,prompt:!choice,enabled:false}});
  });
  await page.goto('/');
  const dialog=page.getByRole('dialog',{name:'调研需求分享'});
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  expect(choice).toEqual({enabled:false,firstOpen:true,consent:'v2'});
  await Promise.all([page.waitForResponse('**/api/research-sharing'),page.reload()]);
  await expect(dialog).toHaveCount(0);
});
