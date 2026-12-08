import { expect, test } from '@playwright/test';
import { firstRunFixture } from '../fixtures/first-run-browser.mjs';

const path = '/api/industry/shared-company-cards';
const first = { name: '示例甲公司', url: 'https://example.feishu.cn/docx/Alpha123' };
const second = { name: '示例乙公司', url: 'https://example.feishu.cn/docx/Beta123' };

test('未绑定可查看、搜索并刷新本机卡片，启动公司追踪时才扫码', async ({page}) => {
  const flow = await firstRunFixture(page);
  let items = [first, second];
  const reads = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (/^\/api\/(industry|analysis|briefings|tasks)(\/|$)/.test(url.pathname)) reads.push([request.method(),url.pathname + url.search]);
  });
  await page.route('**' + path, route => route.fulfill({json:{companies:items}}));
  await page.goto('/?view=library');
  const card = item => page.getByRole('link',{name:`打开${item.name}的公司文档（新窗口）`,exact:true});
  await expect(card(first)).toHaveAttribute('href',first.url);
  await expect(card(first)).toHaveAttribute('target','_blank');
  await expect(card(second)).toBeVisible();
  await expect(page.getByRole('button',{name:/删除公司资料|AI 会话/})).toHaveCount(0);
  const search = page.getByRole('searchbox',{name:'搜索公司名称',exact:true});
  await search.fill('乙');
  await expect(card(first)).toHaveCount(0);
  await expect(card(second)).toBeVisible();
  await search.fill('未收录');
  await expect(page.getByText('没有匹配的公司',{exact:true})).toBeVisible();
  await search.fill('');
  items = [first];
  await page.getByRole('button',{name:'刷新共享公司档案',exact:true}).click();
  await expect(card(second)).toHaveCount(0);
  await expect(card(first)).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(reads).toEqual([['GET',path], ['GET',path]]);
  expect(flow.writes).toEqual([]);
  await page.getByRole('button',{name:'启动公司追踪',exact:true}).first().click();
  await expect(page.getByRole('dialog').getByRole('img',{name:'飞书账号登录与应用绑定二维码'})).toBeVisible();
  expect(flow.writes).toEqual([['registration',{refresh:false}]]);
  expect(reads.every(([method,route]) => method === 'GET' && route === path)).toBe(true);
});

test('飞书状态不可用时仍能读本机卡片，失败后仅重试本机列表', async ({page}) => {
  const flow = await firstRunFixture(page);
  await page.route('**/api/feishu-binding',route => route.fulfill({status:503,json:{error:'暂时无法验证飞书账号'}}));
  let fail = true;
  await page.route('**'+path,route => fail ? route.fulfill({status:503,json:{error:'本机索引暂时不可用'}}) : route.fulfill({json:{companies:[first]}}));
  await page.goto('/?view=library');
  const panel = page.getByRole('tabpanel');
  await expect(panel.getByRole('alert')).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  fail = false;
  await page.getByRole('button',{name:'刷新共享公司档案',exact:true}).click();
  await expect(panel.getByRole('link',{name:`打开${first.name}的公司文档（新窗口）`})).toBeVisible();
  await expect(panel.getByRole('alert')).toHaveCount(0);
  expect(flow.writes).toEqual([]);
});
