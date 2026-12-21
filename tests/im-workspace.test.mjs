import test from 'node:test';
import assert from 'node:assert/strict';
import { workspacePrompt } from '../server/im-workspace.mjs';
import { newReceiptUrls, isNewReport } from '../server/new-reports.mjs';

const app = { profile: 'work', appId: 'cli_work', ownerOpenId: 'owner-hidden', appSecret: 'secret-hidden' };
const root = { rootName: '当前目录', folderToken: 'current' };
const task = { id: 'work', feishuApp: app, feishuRoot: root, direction: '本地日报', status: 'ready',
  publication: { status: 'published', url: 'https://example.feishu.cn/docx/Previous' } };

test('微信和飞书只提供查询说明，计划变更及大量历史不会再触发整份快照注入', () => {
  let time = '08:00';
  const service = { binding: { applicationSnapshot: () => app }, feishuSettings: () => root,
    store: { setting: () => undefined, list: () => assert.fail('不应扫描任务历史') },
    briefingSchedules: { get: () => ({ time, research: { companies: ['测试公司'], prompt: 'private-prompt' } }) } };
  const prompt = () => workspacePrompt(service, 'http://127.0.0.1:3000');
  const before = prompt();
  for (const item of ['list_tracking', 'get_schedule', 'list_tasks', 'list_reports', '--profile work', '--revision-id', '/api/topics']) {
    assert.ok(before.includes(item));
  }
  assert.doesNotMatch(before, /快照|08:00|测试公司|owner-hidden|secret-hidden|private-prompt/);
  assert.ok(before.length < 700);
  time = '09:20';
  assert.equal(prompt(), before);
});

test('a new daily receipt does not reannounce its existing total or archived company', () => {
  const url = 'https://example.feishu.cn/docx/Daily';
  const company = 'https://example.feishu.cn/docx/Company';
  const daily = { id: 'daily', feishuApp: app, feishuRoot: root, industryLibrary: { companies: [{ url: company }] } };
  daily.newReportUrls = newReceiptUrls({ list: () => [task] }, daily, {
    url, topicTotalUrl: task.publication.url + '?from=share', companies: [{ url: company }],
  });
  assert.deepEqual(daily.newReportUrls, [url]);
  assert.equal(isNewReport(daily, task.publication.url), false);
  assert.equal(isNewReport(daily, url), true);
});
