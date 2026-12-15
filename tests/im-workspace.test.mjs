import test from 'node:test';
import assert from 'node:assert/strict';
import { workspacePrompt } from '../server/im-workspace.mjs';
import { newReceiptUrls, isNewReport } from '../server/new-reports.mjs';

const app = { profile: 'work', appId: 'cli_work', ownerOpenId: 'owner-hidden', appSecret: 'secret-hidden' };
const root = { rootName: '当前目录', folderToken: 'current' };
const task = { id: 'work', feishuApp: app, feishuRoot: root, direction: '本地日报', status: 'ready',
  publication: { status: 'published', url: 'https://example.feishu.cn/docx/Previous' } };

test('IM snapshot follows the active space and schedule without including credentials or raw prompts', () => {
  let time = '08:00';
  const service = { binding: { applicationSnapshot: () => app }, feishuSettings: () => root,
    store: { setting: () => undefined, list: () => [task, { ...task, direction: '其他目录日报', feishuRoot: { folderToken: 'other' } }] },
    briefingSchedules: { get: () => ({ time, research: { companies: ['测试公司'], prompt: 'private-prompt' } }) } };
  const snapshot = () => workspacePrompt(service, 'http://127.0.0.1:3000');
  assert.match(snapshot(), /通用问题.*不要默认查询工作台报告/);
  assert.match(snapshot(), /web_search.*web_fetch/);
  for (const item of ['08:00', '测试公司', '本地日报', '--profile work', '--revision-id', '/api/topics']) assert.ok(snapshot().includes(item));
  assert.doesNotMatch(snapshot(), /其他目录日报|owner-hidden|secret-hidden|private-prompt/);
  time = '09:20';
  assert.match(snapshot(), /09:20/);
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
