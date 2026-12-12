import { test, expect } from '@playwright/test';

test('bind, activate, push a published report, and disable WeChat', async ({ page }) => {
  const before = await page.request.get('/api/wechat');
  expect(before.headers()['cache-control']).toBe('no-store');
  expect(await before.json()).toEqual({ state: 'unbound' });
  const rejected = await page.request.post('/api/wechat/bind', { headers: { Origin: 'https://outside.example' }, data: {} });
  expect(rejected.status()).toBe(403);
  expect((await page.request.post('/api/wechat/bind', { data: 'text/plain' })).status()).toBe(415);

  try {
    await page.goto('/');
    await page.locator('.industry-top').getByRole('button', { name: '设置', exact: true }).click();
    await expect(page.getByRole('tab', { name: '版本信息' })).toHaveAttribute('aria-selected', 'true');
    await page.getByRole('tab', { name: '微信推送' }).click();
    await page.getByRole('button', { name: '扫码绑定微信' }).click();
    await expect(page.getByRole('img', { name: '个人微信绑定二维码' })).toHaveAttribute('src', /^data:image\/png;base64,/);
    await page.getByRole('button', { name: '取消扫码' }).click();
    await expect(page.getByRole('img', { name: '个人微信绑定二维码' })).toHaveCount(0);
    await page.getByRole('button', { name: '扫码绑定微信' }).click();
    await page.getByRole('textbox', { name: '微信验证码' }).fill('123456');
    await page.getByRole('button', { name: '提交验证码' }).click();
    await expect(page.getByText('微信推送已启用。')).toBeVisible();

    const started = await page.request.post('/api/topics', { data: { question: '微信通知验收主题', sources: ['全网'] } });
    expect(started.ok(), await started.text()).toBe(true);
    const { id } = await started.json();
    await expect.poll(async () => (await (await page.request.get('/api/tasks/' + id)).json()).task?.publication?.status).toBe('published');
    await expect(page.getByText('最近一次推送：已发送。')).toBeVisible();
    await page.getByRole('button', { name: '停用微信推送' }).click();
    await expect(page.getByText('尚未绑定个人微信。')).toBeVisible();
  } finally {
    await page.request.delete('/api/wechat', { data: {} });
  }
});
