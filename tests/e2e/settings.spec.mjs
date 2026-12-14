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
