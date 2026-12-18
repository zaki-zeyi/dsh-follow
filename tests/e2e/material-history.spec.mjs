import { test, expect } from '@playwright/test';

const sessionTaskId = '11111111-1111-4111-8111-111111111111';
const title = '大模型推理芯片的量产进度与客户验证';
const original = 'https://example.com/research';
const minutes = 'https://example.feishu.cn/docx/Minutes';
const items = ['芯片行业访谈', '智能驾驶产品路线与融资进展', '算力集群扩容计划及配套设施建设', '网络资料'].map((sourceTitle, i) => {
  const url = 'https://example.feishu.cn/docx/Transcript' + i;
  return {
    id: 'cloud-' + i, remoteOnly: true, status: 'ready', direction: '内部资料解析 · 网络资料',
    createdAt: '2026-11-16T10:48:55Z', sessionTaskId: i === 0 ? sessionTaskId : undefined, materialTitle: i === 0 ? title : undefined,
    internal: { sourceType: 'url', source: url, sourceLabel: '网络资料', directoryName: '内部资料' },
    publication: { url, sourceTitle, ...(i < 3 ? { minutesUrl: minutes, sourceMaterialUrl: original } : {}) },
  };
});

test('其他资料显示实际主题、三类链接与原会话，历史卡片按可用宽度排成一至四列', async ({ page }) => {
  await page.route('**/api/internal-materials*', route => route.fulfill({ json: { items, syncedAt: new Date().toISOString() } }));
  await page.route('**/api/wechat/deliveries', route => route.fulfill({ json: [
    { link: minutes, feishu: 'sent', wechat: 'sent' },
  ] }));
  await page.route('**/api/tasks/' + sessionTaskId, route => route.fulfill({ json: { task: {
    ...items[0], id: sessionTaskId, nativeSession: true, nativeSessionId: 'saved-session',
  } } }));
  await page.goto('/?view=internal');
  const cards = page.locator('.materials-page article');
  await expect(cards).toHaveCount(4);
  const first = cards.first();
  await expect(first.getByRole('heading')).toHaveText(title);
  for (const [name, url] of [['逐字稿', items[0].publication.url], ['会议纪要', minutes], ['原始资料', original]]) {
    await expect(first.getByRole('link', { name })).toHaveAttribute('href', url);
  }
  const deliveryRows = first.locator('.report-delivery');
  await expect(deliveryRows).toHaveText([
    '逐字稿：飞书无记录微信无记录',
    '纪要：飞书已发送微信已发送',
  ]);
  await expect(cards.last().getByRole('heading')).toHaveText(/历史逐字稿 · .*18:48/);
  await expect(cards.last().getByRole('link')).toHaveCount(1);
  await expect(cards.last().locator('.report-delivery')).toHaveCount(1);
  await expect(cards.last().getByRole('button', { name: 'AI 会话详情' })).toBeDisabled();
  for (const [width, columns] of [[1680,4], [1380,3], [1024,2], [420,1]]) {
    await page.setViewportSize({ width, height: 930 });
    await expect.poll(() => cards.evaluateAll(nodes => new Set(nodes.map(node => node.getBoundingClientRect().left)).size)).toBe(columns);
    expect(await cards.evaluateAll(nodes => nodes.every(node => node.scrollWidth <= node.clientWidth + 1))).toBe(true);
    expect(await page.locator('.industry-sidebar').evaluate(sidebar =>
      [...sidebar.querySelectorAll('nav button')].every(button => button.getBoundingClientRect().right <= sidebar.getBoundingClientRect().right))).toBe(true);
    if (columns === 4 || columns === 1) await page.screenshot({ path: 'artifacts/materials-' + columns + '.png', fullPage: true });
  }
  await page.getByRole('textbox', { name: '搜索其他资料' }).fill('芯片行业访谈');
  await expect(cards).toHaveCount(1);
  await first.getByRole('button', { name: 'AI 会话详情' }).click();
  await expect(page).toHaveURL(new RegExp('#' + sessionTaskId + '$'));
  await expect(page.getByRole('region', { name: 'DSH 原生会话' })).toBeVisible();
});
