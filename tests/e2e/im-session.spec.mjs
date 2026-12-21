import { test, expect } from '@playwright/test';

for (const channel of ['wechat', 'feishu']) {
  const wechat = channel === 'wechat';
  test((wechat ? '微信' : '飞书') + '绑定窗口刷新后只显示一条消息连接，不显示手动新建会话', async ({ page }) => {
    const requests = [];
    await page.route('**/api/im-sessions/**', route => {
      requests.push(route.request().url());
      return route.fulfill({ json: { state: 'ready', revision: 'a'.repeat(64) } });
    });
    await page.route('**/api/wechat', route => route.fulfill({ json: {
      state: 'ready', userName: '测试', connection: { state: 'connected' },
    } }));
    await page.route('**/api/feishu-binding', route => route.fulfill({ json: {
      bound: true, available: true, canRepairPrivateChat: true, appId: 'cli_fixture123', userName: '原账号',
    } }));
    await page.route('**/api/feishu-binding/connection', route => route.fulfill({ json: { state: 'listening' } }));
    await page.goto('/');
    await page.getByRole('button', { name: wechat ? /^已绑定微信$/ : /管理飞书绑定/ }).click();
    const panel = page.getByRole('dialog').getByRole('region', { name: '消息连接' });
    await expect(panel).toContainText(wechat ? '已连接' : '监听已启动，连接待确认');
    for (let i = 0; i < 7; i++) {
      await page.evaluate(() => new Promise(resolve => {
        document.dispatchEvent(new Event('visibilitychange'));
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }));
      await expect(panel).toHaveCount(1);
    }
    await expect(page.getByRole('dialog').getByRole('button', { name: '新建会话' })).toHaveCount(0);
    expect(requests).toEqual([]);
  });
}
