import { test, expect } from '@playwright/test';

const install = { documentationUrl: 'https://github.com/larksuite/cli#installation--quick-start', nodeUrl: 'https://nodejs.org/en/download', windowsCommand: 'npx.cmd --yes @larksuite/cli@latest install', unixCommand: 'npx --yes @larksuite/cli@latest install' };
test('全局飞书环境：未安装时展示官方指引，安装后检测恢复且不触碰绑定', async ({ page }) => {
  let ready = false; const writes = [];
  page.on('request', r => { if (r.method() !== 'GET' && /feishu-(?:binding|registration|application)/.test(r.url())) writes.push(r.url()); });
  await page.route('**/api/feishu-cli', route => route.fulfill({ json: { install, platform: 'win32', status: ready ? 'ready' : 'missing', version: ready ? '1.2.3' : undefined, message: '未找到飞书 CLI，请安装官方 CLI 后重新检测' } }));
  await page.goto('/');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('tab', { name: '平台日志', exact: true }).click();
  await page.getByRole('tab', { name: '飞书连接监测', exact: true }).click();
  const setup = page.getByRole('region', { name: '飞书 CLI 环境', exact: true });
  await expect(setup.getByLabel('官方安装命令', { exact: true })).toHaveValue(install.windowsCommand);
  await expect(setup.getByRole('link', { name: '官方安装说明' })).toHaveAttribute('href', install.documentationUrl);
  await expect(setup.getByText(/网页版请在服务所在机器安装/)).toBeVisible();
  await page.screenshot({ path: 'artifacts/lark-setup-guide.png', fullPage: true });
  ready = true; await setup.getByRole('button', { name: '重新检测 CLI' }).click();
  await expect(setup.getByText('CLI 可用 · 1.2.3', { exact: true })).toBeVisible();
  await expect(setup.getByLabel('官方安装命令', { exact: true })).toHaveCount(0);
  expect(writes).toEqual([]);
});

test('飞书 API 直连不需要 CLI，连接监测仍可用', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/feishu-cli', route => route.fulfill({ json: { status: 'not_required', message: '当前飞书连接不需要安装 CLI' } }));
  await page.route('**/api/feishu-monitor/logs?*', route => route.fulfill({ json: { items: [] } }));
  await page.goto('/?view=settings');
  await page.getByRole('tab', { name: '平台日志', exact: true }).click();
  await page.getByRole('tab', { name: '飞书连接监测', exact: true }).click();
  const monitor = page.getByRole('region', { name: '飞书连接监测', exact: true });
  const direct = monitor.getByRole('region', { name: '飞书 API 直连', exact: true });
  await expect(direct.getByRole('status')).toHaveText('当前飞书连接不需要安装 CLI');
  await expect(monitor.getByRole('button', { name: '立即检测连接', exact: true })).toBeEnabled();
  await expect(monitor.getByLabel('官方安装命令', { exact: true })).toHaveCount(0);
  await expect(monitor.getByRole('button', { name: '重新检测 CLI', exact: true })).toHaveCount(0);
  await expect(direct.getByRole('link')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('绑定前CLI缺失时显示安装帮助，不误导用户重复扫码', async ({ page }) => {
  await page.route('**/api/feishu-cli', route => route.fulfill({ json: { install, platform: 'win32', status: 'missing', message: '未找到飞书 CLI' } }));
  await page.route('**/api/feishu-binding', route => route.fulfill({ json: { bound: false, available: false, code: 'LARK_CLI_NOT_FOUND', error: '未找到飞书 CLI' } }));
  await page.route('**/api/feishu-registration', route => route.fulfill({ status: 503, json: { code: 'LARK_CLI_NOT_FOUND', error: '未找到飞书 CLI，请先安装或修复' } }));
  await page.goto('/'); await page.getByRole('button', { name: '绑定飞书', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('官方安装命令', { exact: true })).toHaveValue(install.windowsCommand);
  await expect(dialog.getByAltText('飞书账号登录与应用绑定二维码')).toHaveCount(0);
});

test('页签报错可直接打开统一环境检查，不需要离开当前页面', async ({ page }) => {
  await page.route('**/api/feishu-cli', route => route.fulfill({ json: { install, platform: 'win32', status: 'missing', message: '未找到飞书 CLI' } }));
  await page.route('**/api/industry/library*', route => route.fulfill({ status: 503, json: { error: '未找到 Lark CLI，请检查安装路径' } }));
  await page.goto('/'); await page.getByRole('button', { name: '检查飞书环境', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '飞书环境检查' });
  await expect(dialog.getByLabel('官方安装命令', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: '关闭飞书环境检查' }).click(); await expect(dialog).toHaveCount(0);
});

for (const recovered of [true, false]) test(`CLI 可用不清横幅，实际重试${recovered ? '成功才清除' : '失败保留原因'}`, async ({ page }) => {
  let attempts = 0;
  const message = '飞书本地签名密钥不可用，请重新授权';
  await page.route('**/api/feishu-cli', route => route.fulfill({ json: { install, platform: 'win32', status: 'ready', version: '1.0.98' } }));
  await page.route('**/api/industry/library*', route => {
    if (new URL(route.request().url()).searchParams.get('refresh') === 'true') {
      attempts++;
      if (!recovered || attempts === 1) return route.fulfill({ status: 502, json: { error: message } });
    }
    return route.fulfill({ json: { companies: [], syncedAt: null } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '检查飞书环境', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '飞书环境检查' });
  await expect(dialog.getByText('CLI 可用 · 1.0.98', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '重新检测 CLI', exact: true })).toBeEnabled();
  await expect(page.locator('.industry-error')).toContainText(message);
  expect(attempts).toBe(1);
  await dialog.getByRole('button', { name: '重试失败的读取', exact: true }).click();
  if (recovered) {
    await expect(dialog.getByText('索引读取已恢复，对应错误横幅已清除。', { exact: true })).toBeVisible();
    await expect(page.locator('.industry-error')).toHaveCount(0);
  } else {
    await expect(dialog.getByText(`读取仍未恢复：${message}`, { exact: true })).toBeVisible();
    await expect(page.locator('.industry-error')).toContainText(message);
  }
  expect(attempts).toBe(2);
});
