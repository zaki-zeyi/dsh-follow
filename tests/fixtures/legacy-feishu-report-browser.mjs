export const legacyReportId = '73000000-0000-4000-8000-000000000001';
export const legacyReportUrl = `/?view=history#${legacyReportId}`;
export const verifiedReportUrl = 'https://example.feishu.cn/docx/LegacyFixture';

export const legacyReportTask = {
  id: legacyReportId,
  direction: '虚构样本：储能产业链调研',
  status: 'ready',
  stage: 'done',
  createdAt: '2026-09-24T02:30:00.000Z',
  updatedAt: '2026-09-24T03:18:00.000Z',
  cloudOnly: false,
  report: {
    title: '储能产业链观察 · 历史报告',
    summary: '这份虚构报告记录了三条样本发现，供升级后核对本地历史内容。',
    markdown: [
      '## 关键发现',
      '',
      '1. 样本甲侧重长时储能，当前仍处于示范阶段。',
      '2. 样本乙重点关注运维成本，暂无可比口径。',
      '3. 样本丙披露了新的测试方案，尚未公布结果。',
      '',
      '## 核对说明',
      '',
      '- 本报告仅含虚构数据，未调用飞书或调研服务。',
      '- 原始正文保留在本地。',
    ].join('\n'),
  },
  publication: { target: 'local', status: 'published', url: `/api/local/documents/local-${legacyReportId}-v1` },
  legacyFeishuSave: { available: true },
};

export const verifiedPublication = { owner: 'platform', target: 'feishu', status: 'published', url: verifiedReportUrl };

export async function mockLegacyReport(page, baseURL, { task = legacyReportTask, onRead, onPublish, transport = 'openapi' } = {}) {
  let current = task;
  const writes = [], unexpected = [];
  const origin = new URL(baseURL).origin;
  await page.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) { unexpected.push(url.href); return route.abort(); }
    const path = url.pathname;
    if (path === '/fixture-legacy-host') return route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><iframe title="工作台" src="/?embed=dsh&view=history" style="width:95vw;height:95vh"></iframe>',
    });
    if (!path.startsWith('/api/')) return route.continue();
    if (request.method() !== 'GET') {
      writes.push({ path, method: request.method(), body: request.postDataJSON() });
      if (request.method() === 'POST' && path === `/api/tasks/${legacyReportId}/publish` && onPublish) {
        return onPublish(route, next => { current = next; });
      }
    } else {
      if (path === `/api/tasks/${legacyReportId}` && onRead) return onRead(route, current);
      const responses = {
        '/api/config': { mode: 'native', cloudOnly: true },
        '/api/tasks': { items: [], nextCursor: null },
        '/api/industry/library': { companies: [] },
        '/api/industry/company-options': { companies: [] },
        '/api/analysis/reports': { reports: [], tasks: [] },
        '/api/feishu-binding': { transport, bound: true, userName: '样本用户', appName: '示例应用' },
        [`/api/tasks/${legacyReportId}`]: { task: current, events: [] },
      };
      if (Object.hasOwn(responses, path)) return route.fulfill({ json: responses[path] });
    }
    unexpected.push(path);
    return route.fulfill({ status: 404, json: { error: '未设置此测试端点' } });
  });
  return { writes, unexpected };
}
