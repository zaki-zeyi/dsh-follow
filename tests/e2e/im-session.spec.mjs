import { test, expect } from '@playwright/test';

for (const [channel, label] of [['wechat', '微信'], ['feishu', '飞书']]) {
  test(label + '绑定窗口支持核对后新建会话，取消和会话变化时不切换', async ({ page }) => {
    const url = '**/api/im-sessions/' + channel;
    const calls = [];
    let revision = 'a'.repeat(64);
    await page.route('**/api/wechat', route => route.fulfill({ json: { state: 'ready', userName: '测试' } }));
    await page.route('**/api/feishu-binding', route => route.fulfill({
      json: { bound: true, available: true, appId: 'cli_fixture123', userName: '原账号' }
    }));
    await page.route(url, route => route.fulfill({ json: { state: 'ready', revision, issue: 'summary_balance' } }));
    await page.route(url + '/reset', route => {
      const body = route.request().postDataJSON();
      calls.push(body);
      return body.revision !== revision ? route.fulfill({ status: 409, json: {} }) : route.fulfill({ json: { state: 'empty' } });
    });
    await page.goto('/');
    await page.getByRole('button', { name: channel === 'wechat' ? /^已绑定微信$/ : /管理飞书绑定/ }).click();
    const section = page.getByRole('region', { name: label + '会话' });
    await expect(section.getByRole('status')).toContainText('余额不足');
    const start = section.getByRole('button', { name: '新建会话' });
    const confirm = section.getByRole('button', { name: '确认新建' });
    await start.click();
    await expect(section).toContainText('旧记录保留在 DSH');
    await section.getByRole('button', { name: '取消' }).click();
    expect(calls).toEqual([]);
    await start.click();
    revision = 'b'.repeat(64);
    await confirm.click();
    await expect(section.getByRole('alert')).toContainText('重新核对');
    await start.click();
    await confirm.click();
    await expect(section.getByRole('status')).toContainText('下一条' + label + '私聊将开启新会话');
    expect(calls).toEqual([{ confirmed: true, revision: 'a'.repeat(64) }, { confirmed: true, revision }]);
  });
}
