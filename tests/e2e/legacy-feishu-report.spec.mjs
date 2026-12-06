import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import {
  legacyReportId, legacyReportTask, legacyReportUrl, mockLegacyReport, verifiedPublication, verifiedReportUrl,
} from '../fixtures/legacy-feishu-report-browser.mjs';

test.use({ viewport: { width: 1440, height: 1000 }, colorScheme: 'light', locale: 'zh-CN' });

const report = page => page.getByRole('region', { name: legacyReportTask.report.title });
const save = page => page.getByRole('button', { name: '保存到飞书', exact: true });

async function openReport(page) {
  await page.goto(legacyReportUrl);
  await expect(page.getByRole('heading', { name: legacyReportTask.direction, exact: true })).toBeVisible();
  await expect(page.getByRole('status', { name: '已绑定飞书：样本用户，当前应用：示例应用' })).toBeVisible();
}

async function screenshot(page, path) {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path, animations: 'disabled' });
}

test('OpenAPI 保留历史报告，进入详情不会自动保存，可下载原始正文', async ({ page, baseURL }) => {
  const { writes, unexpected } = await mockLegacyReport(page, baseURL);
  await openReport(page);
  if (process.env.LEGACY_REPORT_BEFORE_SCREENSHOT) {
    await expect(page.getByRole('heading', { name: '请从 DSH 打开原生会话', exact: true })).toBeVisible();
    await screenshot(page, process.env.LEGACY_REPORT_BEFORE_SCREENSHOT);
    return;
  }
  const local = report(page);
  await expect(local).toBeVisible();
  await expect(local).toContainText(legacyReportTask.report.summary);
  await expect(local.locator('pre')).toHaveJSProperty('textContent', legacyReportTask.report.markdown);
  await expect(save(local)).toBeEnabled();
  if (process.env.LEGACY_REPORT_AFTER_SCREENSHOT) await screenshot(page, process.env.LEGACY_REPORT_AFTER_SCREENSHOT);
  const downloadPromise = page.waitForEvent('download');
  await local.getByRole('button', { name: '下载 Markdown' }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/\.md$/);
  expect(await readFile(await download.path(), 'utf8')).toBe(legacyReportTask.report.markdown);
  expect(writes).toEqual([]);
  expect(unexpected).toEqual([]);
});

test('仅在点击后保存，等待时不可重复提交，失败保留正文，成功后展示验证链接', async ({ page, baseURL }) => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  let attempts = 0;
  const published = { ...legacyReportTask, publication: verifiedPublication, legacyFeishuSave: { available: false } };
  const error = '此次保存无法验证，本地报告已保留。';
  const { writes, unexpected } = await mockLegacyReport(page, baseURL, {
    onPublish: async (route, update) => {
      if (++attempts === 1) {
        await pending;
        return route.fulfill({ status: 409, json: { error } });
      }
      update(published);
      return route.fulfill({ status: 200, json: published });
    },
  });
  await openReport(page);
  expect(writes).toEqual([]);
  await save(report(page)).click();
  const busy = report(page).getByRole('button', { name: '正在保存…' });
  await expect(busy).toBeDisabled();
  await expect(busy).toHaveAttribute('aria-busy', 'true');
  await expect.poll(() => writes.length).toBe(1);
  release();
  await expect(report(page).getByRole('alert')).toContainText(error);
  await expect(report(page).locator('pre')).toHaveJSProperty('textContent', legacyReportTask.report.markdown);
  await save(report(page)).click();
  const publishedLink = report(page).getByRole('link', { name: '在飞书中打开' });
  await expect(publishedLink).toHaveAttribute('href', verifiedReportUrl);
  await expect(publishedLink).toHaveAttribute('target', '_blank');
  await expect(publishedLink).toHaveAttribute('rel', /\bnoopener\b/);
  await expect(save(report(page))).toHaveCount(0);
  await expect(report(page).getByRole('alert')).toHaveCount(0);
  await expect(report(page).locator('pre')).toHaveJSProperty('textContent', legacyReportTask.report.markdown);
  await page.reload();
  await expect(publishedLink).toHaveAttribute('href', verifiedReportUrl);
  expect(writes).toEqual(Array.from({ length: 2 }, () => ({ path: `/api/tasks/${legacyReportId}/publish`, method: 'POST', body: {} })));
  expect(unexpected).toEqual([]);
});

test('未完成的详情轮询不会覆盖已验证的保存结果', async ({ page, baseURL }) => {
  let reportReadStarted, releaseRead;
  const staleReadStarted = new Promise(resolve => { reportReadStarted = resolve; });
  const staleReadHeld = new Promise(resolve => { releaseRead = resolve; });
  let reads = 0;
  const published = { ...legacyReportTask, publication: verifiedPublication, legacyFeishuSave: { available: false } };
  await mockLegacyReport(page, baseURL, {
    onRead: async (route, task) => {
      if (++reads === 2) { reportReadStarted(); await staleReadHeld; }
      return route.fulfill({ json: { task } });
    },
    onPublish: (route, update) => { update(published); return route.fulfill({ status: 200, json: published }); },
  });
  await openReport(page);
  await staleReadStarted;
  await save(report(page)).click();
  const publishedLink = report(page).getByRole('link', { name: '在飞书中打开' });
  await expect(publishedLink).toBeVisible();
  const response = page.waitForResponse(r => r.url().endsWith(`/api/tasks/${legacyReportId}`) && r.request().method() === 'GET');
  releaseRead();
  expect((await (await response).json()).task.publication.target).toBe('local');
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(save(report(page))).toHaveCount(0);
  await expect(publishedLink).toHaveAttribute('href', verifiedReportUrl);
});

test('旧保存状态未知时保留正文与原因，不执行 HTML 或渲染不安全链接', async ({ page, baseURL }) => {
  const reason = '旧版飞书上传结果无法确认，不会再次创建；本地报告和导出已保留。';
  const markup = '<img src="https://example.invalid/untrusted" onerror="window.reportExecuted=true">\n[不安全](javascript:alert(1))';
  const { writes, unexpected } = await mockLegacyReport(page, baseURL, {
    task: {
      ...legacyReportTask,
      report: { ...legacyReportTask.report, markdown: markup },
      legacyFeishuSave: { available: false, reason },
      publication: { ...verifiedPublication, url: 'javascript:window.reportExecuted=true' },
    },
  });
  await openReport(page);
  const local = report(page);
  await expect(local).toContainText(reason);
  await expect(local.locator('pre')).toHaveJSProperty('textContent', markup);
  await expect(local.locator('pre').getByRole('img')).toHaveCount(0);
  await expect(local.getByRole('link')).toHaveCount(0);
  await expect(save(local)).toHaveCount(0);
  expect(await page.evaluate(() => window.reportExecuted)).toBeUndefined();
  expect(writes).toEqual([]);
  expect(unexpected).toEqual([]);
});

for (const [label, transport, task] of [
  ['旧 CLI 任务', 'cli', { ...legacyReportTask, legacyFeishuSave: undefined }],
  ['云端任务', 'openapi', { ...legacyReportTask, cloudOnly: true, report: null, legacyFeishuSave: undefined, publication: verifiedPublication }],
]) test(`${label}没有新增保存操作或本地报告界面`, async ({ page, baseURL }) => {
  const { writes, unexpected } = await mockLegacyReport(page, baseURL, { task, transport });
  await openReport(page);
  await expect(report(page)).toHaveCount(0);
  await expect(save(page)).toHaveCount(0);
  expect(writes).toEqual([]);
  expect(unexpected).toEqual([]);
});

test('宿主消息通过 hash 打开原来的工作台详情', async ({ page, baseURL }) => {
  const { writes, unexpected } = await mockLegacyReport(page, baseURL, {
    task: { ...legacyReportTask, nativeSession: true, nativeSessionId: 'fixture-session' },
  });
  await page.goto('/fixture-legacy-host');
  const workbench = page.frameLocator('iframe');
  await expect(workbench.getByRole('heading', { name: '历史 AI 任务', exact: true })).toBeVisible();
  // Dispatch from the actual parent window so the workbench validates its source and origin.
  await page.evaluate(id => {
    window.reportMessages = [];
    window.addEventListener('message', e => window.reportMessages.push(e.data?.type));
    document.querySelector('iframe').contentWindow.postMessage({ type: 'industry-research:show-report', taskId: id, publish: true }, location.origin);
  }, legacyReportId);
  await expect(report(workbench)).toBeVisible();
  await expect.poll(() => new URL(page.frames()[1].url()).hash).toBe('#' + legacyReportId);
  expect(await page.evaluate(() => window.reportMessages)).not.toContain('industry-research:embed-session');
  expect(writes).toEqual([]);
  expect(unexpected).toEqual([]);
});
