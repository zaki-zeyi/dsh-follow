import { test, expect } from '@playwright/test';
import { reportRequirements } from '../fixtures/prd-9159-prompts.mjs';

async function waitReady(request, id) {
  await expect.poll(async () => (await (await request.get(`/api/tasks/${id}`)).json()).task.status, { timeout: 15000 }).toBe('ready');
}

const requirements = '使用框图对比公司营收增长趋势';
const analysisPost = request => request.method() === 'POST' && new URL(request.url()).pathname === '/api/analysis/tasks';

async function seedCompanies(request) {
  const created = await request.post('/api/industry/tasks', {
    data: { companies: ['后摩智能', '光羽芯辰'], dimensions: ['技术路线'], sources: ['芯东西'], requirements: '' },
  });
  expect(created.status()).toBe(202);
  const task = await created.json();
  await waitReady(request, task.id);
}

test('友商分析：从公司档案生成报告、浏览历史卡片并回到 AI 会话', async ({ page, request }) => {
  await seedCompanies(request);
  await page.goto('/');
  await page.locator('.industry-sidebar').getByRole('button', { name: /友商分析/ }).click();
  await expect(page.getByRole('heading', { name: '友商分析', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '新建友商分析', exact: true }).first().click();

  const dialog = page.getByRole('dialog', { name: '新建友商分析' });
  await expect(dialog.getByRole('heading', { name: '新建友商分析' })).toBeVisible();
  const companyGroup = dialog.getByRole('group', { name: '调研公司' });
  await expect(companyGroup.getByRole('checkbox', { name: '后摩智能', exact: true })).toBeEnabled();
  await expect(companyGroup.locator('input:checked')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: '启动', exact: true })).toBeDisabled();
  await dialog.getByRole('checkbox', { name: '后摩智能', exact: true }).check();
  await dialog.getByRole('checkbox', { name: '光羽芯辰', exact: true }).check();
  await dialog.getByRole('group', { name: '对比维度' }).getByRole('button', { name: '清空', exact: true }).click();
  await dialog.getByRole('checkbox', { name: '技术路线', exact: true }).check();
  const extra = dialog.getByRole('textbox', { name: /其他要求/ });
  const prompt = dialog.getByRole('textbox', { name: /任务 Prompt/ });
  await expect(extra).toHaveAttribute('placeholder', `如：${requirements}`);
  await expect(extra).toHaveValue('');
  await expect(prompt).toHaveValue(/对比报告里的数据必须严格来自【公司档案】/);
  await expect(prompt).toHaveValue(/帮我从飞书根目录【公司档案】里，提取【后摩智能、光羽芯辰】的相关信息，在【技术路线】进行详细对比/);
  await expect(prompt).toHaveValue(new RegExp(`自动保存到飞书根目录的【友商分析】中\n${reportRequirements}$`));
  await extra.fill(` ${requirements} `);
  await expect(prompt).toHaveValue(/其他要求：使用框图对比公司营收增长趋势/);
  const submitted = page.waitForRequest(analysisPost);
  await dialog.getByRole('button', { name: '启动', exact: true }).click();
  expect((await submitted).postDataJSON()).toEqual({ companies: ['后摩智能', '光羽芯辰'], dimensions: ['技术路线'], requirements });

  await expect(page.getByRole('heading', { name: /友商分析 · 后摩智能 × 光羽芯辰/ })).toBeVisible();
  await expect(page.getByText(/已完成 ·/)).toBeVisible({ timeout: 15000 });
  await page.getByRole('button', { name: '← 返回工作台' }).click();
  await expect(page.getByRole('heading', { name: '友商分析', exact: true })).toBeVisible();
  await expect(page.locator('.analysis-report')).toHaveCount(1);
  await expect(page.locator('.analysis-report .company-title')).toHaveAttribute('href', /example\.feishu\.cn\/docx\/AnalysisReport/);
  await page.locator('.analysis-report').getByRole('button', { name: 'AI 会话 ↗' }).click();
  await expect(page.getByRole('heading', { name: /友商分析 · 后摩智能 × 光羽芯辰/ })).toBeVisible();
  await expect(page.getByText('在工作台内继续调研')).toBeVisible();

  const reports = await (await request.get('/api/analysis/reports')).json();
  expect(reports.reports).toHaveLength(1);
  expect(reports.reports[0].taskId).toBeTruthy();
});

test('友商分析：Prompt 随配置更新，只提交有效的其他要求', async ({ page, request }) => {
  await seedCompanies(request);
  await page.route('**/api/analysis/tasks', route => route.fulfill({ status: 409, json: { error: '测试拦截提交' } }));
  await page.goto('/');
  await page.locator('.industry-sidebar').getByRole('button', { name: /友商分析/ }).click();
  await page.getByRole('button', { name: '新建友商分析', exact: true }).first().click();
  const dialog = page.getByRole('dialog', { name: '新建友商分析' });
  await dialog.getByRole('checkbox', { name: '后摩智能', exact: true }).check();
  await dialog.getByRole('checkbox', { name: '光羽芯辰', exact: true }).check();
  const extra = dialog.getByRole('textbox', { name: /其他要求/ });
  const prompt = dialog.getByRole('textbox', { name: /任务 Prompt/ });
  const start = dialog.getByRole('button', { name: '启动', exact: true });
  const baseline = await prompt.inputValue();
  await expect(prompt).not.toBeEditable();

  await extra.fill(requirements);
  await expect(prompt).toHaveValue(new RegExp(requirements));
  const edited = page.waitForRequest(analysisPost);
  await start.click();
  expect((await edited).postDataJSON()).toEqual({ companies: ['后摩智能', '光羽芯辰'], dimensions: expect.any(Array), requirements });
  await expect(dialog.getByRole('alert')).toHaveText('测试拦截提交');

  await extra.fill('  ');
  await expect(prompt).toHaveValue(baseline);
  const omitted = page.waitForRequest(analysisPost);
  await start.click();
  expect((await omitted).postDataJSON()).toEqual({ companies: ['后摩智能', '光羽芯辰'], dimensions: expect.any(Array) });
});

test('友商分析：缓存读取后仍展示进行中和失败任务卡片', async ({ page }) => {
  const card = (id, status, error = null) => ({ taskId: id, title: `对比 ${id}`, companies: ['后摩智能', '光羽芯辰'], dimensions: ['技术路线'], status, error, url: null, createdAt: '2026-11-13T00:00:00Z' });
  await page.route('**/api/analysis/reports*', route => route.fulfill({ json: {
    reports: [], tasks: [card('running-comparison', 'running'), card('failed-comparison', 'failed', '报告保存失败')], syncedAt: new Date().toISOString(),
  } }));
  await page.goto('/');
  await page.locator('.industry-sidebar').getByRole('button', { name: /友商分析/ }).click();
  await expect(page.locator('.analysis-report')).toHaveCount(2);
  await expect(page.locator('.analysis-report .company-state.running')).toHaveText('调研中');
  await expect(page.locator('.analysis-report .company-state.failed')).toHaveText('失败');
  await expect(page.locator('.analysis-report').getByText('报告保存失败')).toBeVisible();
  await expect(page.locator('.analysis-report a.company-title')).toHaveCount(0);
});

test('友商分析卡片保留完成状态和推送结果，隐藏资料不足的公司与原因', async ({page}) => {
  await page.route('**/api/wechat/deliveries', route => route.fulfill({ json:[
    {link:'https://example.feishu.cn/docx/First',feishu:'sent',wechat:'sent'},
  ] }));
  const report = { companies:['甲公司','乙公司'], dimensions:['技术路线'], status:'ready', updatedAt:new Date().toISOString() };
  await page.route('**/api/analysis/reports*', route => route.fulfill({ json: { reports:[
    {...report, title:'对比一',url:'https://example.feishu.cn/docx/First', insufficient:['甲公司'], insufficientReasons:['甲公司未披露规格']},
    {...report, title:'对比二',url:'https://example.feishu.cn/docx/Second', insufficient:[], insufficientReasons:['双方缺少同条件测试']},
  ], tasks:[], syncedAt:new Date().toISOString() } }));
  await page.goto('/');
  await page.locator('.industry-sidebar').getByRole('button', { name: /友商分析/ }).click();
  const cards = page.locator('.analysis-report');
  await expect(cards.locator('.company-state.ready')).toHaveText(['已完成','已完成']);
  const first = cards.filter({hasText:'对比一'});
  await expect(first.getByText('甲公司 × 乙公司')).toBeVisible();
  await expect(first.getByText('飞书已推送，微信已推送')).toBeVisible();
  await expect(first.getByRole('link')).toHaveAttribute('href', 'https://example.feishu.cn/docx/First');
  await expect(cards.getByText(/资料不足|甲公司未披露规格|双方缺少同条件测试/)).toHaveCount(0);
  await expect(cards.getByRole('button', {name:'重试'})).toHaveCount(0);
});
