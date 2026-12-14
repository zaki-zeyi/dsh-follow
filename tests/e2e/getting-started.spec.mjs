import { expect, test } from '@playwright/test';

test('升级后识别已有绑定和日报，关闭只对当前版本生效', async ({ page }) => {
  await page.route('**/api/wechat', route => route.fulfill({ json: { state: 'ready', userName: '测试用户' } }));
  await page.route('**/api/workbench-model', route => route.fulfill({ json: { available: true, selection: { name: '测试模型' } } }));
  const item = { topic: { topicId: 'sample', question: '模型发布' }, dailyReports: [], schedule: { enabled: true, time: '10:00' } };
  await page.route(/\/api\/topics(\?|$)/, route => route.fulfill({ json: { items: [item] } }));
  await page.goto('/');
  const guide = page.getByRole('region', { name: '使用引导' });
  await expect(guide).toContainText('5 / 5');
  await expect(guide.locator('li:first-child .guide-arrow')).toHaveCount(0);
  await expect(guide.locator('li + li > .guide-arrow[aria-hidden="true"]')).toHaveCount(4);
  await guide.getByRole('button', { name: '关闭使用引导' }).click();
  await page.reload();
  await expect(page.getByRole('heading', { name: '主题追踪', exact: true })).toBeVisible();
  await expect(guide).toHaveCount(0);
  await page.evaluate(() => localStorage.setItem('dsh-follow:guide-dismissed', '0.13.130'));
  item.schedule.enabled = false;
  await page.reload();
  await expect(guide).toContainText('4 / 5');
  await guide.getByRole('button', { name: '引导：设置日报' }).click();
  await expect(page.getByRole('dialog', { name: '设置主题追踪日报' })).toBeVisible();
});

test('首次使用可通过引导启动主题调研，公司日报已开启时自动勾选', async ({ page }) => {
  await page.route(/\/api\/topics(\?|$)/, route => route.fulfill({ json: { items: [], companyDailyEnabled: true } }));
  await page.goto('/');
  const guide = page.getByRole('region', { name: '使用引导' });
  await expect(guide).toContainText('设置日报已完成');
  await guide.getByRole('button', { name: '引导：启动主题调研' }).click();
  await expect(page.getByRole('dialog', { name: '启动主题追踪' })).toBeVisible();
});
