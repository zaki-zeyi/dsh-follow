import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { createWorkbenchActions, workbenchActionPrompt } from '../server/im-workbench-actions.mjs';

const topicId = 'baf721e5-1b57-449c-93e2-2140798e7ad8';
const research = { companies: ['后摩智能'], dimensions: ['技术路线'], sources: ['全网'], requirements: '' };
const action = (operation, args) => JSON.stringify({ action: 'workbench', operation, args });

async function fixture(t, route) {
  const requests = [];
  const app = { profile: 'watch', appId: 'cli_example', ownerOpenId: 'ou_owner' };
  let root = { folderToken: 'current-root' };
  const service = {
    store: { get: () => undefined, setting: () => undefined },
    binding: { applicationSnapshot: () => app },
    feishuSettings: () => root,
  };
  const server = createServer(async (req, res) => {
    let text = '';
    for await (const part of req) text += part;
    const request = { method: req.method, url: req.url, headers: req.headers, body: text ? JSON.parse(text) : undefined };
    requests.push(request);
    const response = await route(request);
    res.writeHead(response ? 200 : 404, { 'Content-Type': 'application/json' }).end(JSON.stringify(response ?? {}));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const operations = createWorkbenchActions(service, `http://127.0.0.1:${server.address().port}`);
  const context = { signal: new AbortController().signal, isCurrent: operations.capture(() => true), messageKey: 'wechat:bound-account:message-1' };
  return { requests, changeRoot: () => { root = { folderToken: 'other-root' }; }, reply: value => operations.reply(value, context) };
}

test('日报查询沿用既有列表接口，并仅返回当前工作台指定日期的结果', async t => {
  const { reply, requests } = await fixture(t, ({ url }) => url === '/api/briefings?kind=daily' ? { items: [
    { direction: '公司追踪日报：2026.12.13日', status: 'ready', briefing: { kind: 'daily' },
      publication: { status: 'published', url: 'https://example.feishu.cn/docx/daily13' } },
    { direction: '公司追踪日报：2026.12.12日', status: 'ready', briefing: { kind: 'daily' },
      publication: { status: 'published', url: 'https://example.feishu.cn/docx/daily12' } },
  ] } : url === '/api/topics' ? { items: [{
    dailyReports: [{ direction: '专题日报 · AI Agent', status: 'queued', topic: { window: { reportDate: '2026-12-13' } } }],
  }], digest: { date: '2026-12-13', url: 'https://example.feishu.cn/docx/digest13' } } : null);
  const result = await reply(action('list_reports', { kind: 'daily_all', date: '2026-12-13' }));
  assert.match(result, /daily13/);
  assert.match(result, /AI Agent.*排队中/);
  assert.match(result, /digest13/);
  assert.ok(!result.includes('daily12'));
  assert.ok(requests.every(request => request.method === 'GET'));
});

test('聊天启动公司和专题追踪时，提交经过校验的业务参数和稳定请求标识', async t => {
  const { reply, requests } = await fixture(t, ({ url }) => ['/api/industry/tasks', '/api/topics'].includes(url)
    ? { id: 'task-created', direction: '已受理的调研', status: 'queued' } : null);
  assert.match(await reply(action('start_company_research', research)), /排队中\n任务 ID：task-created/);
  assert.match(await reply(action('start_topic_tracking', { question: '芯片技术' })), /排队中/);
  assert.deepEqual(requests[0].body, research);
  assert.equal(requests[0].headers['x-start-briefing-schedules'], 'true');
  assert.equal(requests[1].headers['x-start-topic-daily'], 'true');
  assert.deepEqual(requests[1].body, { question: '芯片技术', sources: ['全网'], requirements: '' });
  assert.match(requests[0].headers['idempotency-key'], /^[a-f0-9]{64}$/);
  assert.equal(requests[0].headers['idempotency-key'], requests[1].headers['idempotency-key']);
  assert.match(await reply(action('start_company_research', { ...research, prompt: 'unsupported' })), /没能确认/);
  assert.equal(requests.length, 2);
});

test('定时设置合并现有计划，绑定变化后拒绝后续操作', async t => {
  const topicResearch = { question: 'AI Agent', sources: ['芯东西'], requirements: '保留来源' };
  const weeklyResearch = { ...research, requirements: '保留原周报的额外要求' };
  const { reply, requests, changeRoot } = await fixture(t, ({ url, method, body }) => {
    if (url === '/api/topics') return { items: [{ topic: { ...topicResearch, topicId } }] };
    if (url === `/api/topics/${topicId}/schedule`) return method === 'GET'
      ? { time: '10:00', lookbackDays: 2, research: topicResearch }
      : { ...body, nextRunAt: '2026-12-14T01:00:00.000Z' };
    if (url === '/api/briefings/schedule?kind=weekly') return { kind: 'weekly', time: '10:00', weekday: 5, research: weeklyResearch };
    if (url === '/api/briefings/schedule') return body;
    return null;
  });
  assert.match(await reply(action('set_topic_daily', { topic: 'AI Agent', time: '09:00' })), /已保存.*每天 09:00/);
  assert.deepEqual(requests[2].body, { time: '09:00', enabled: true, lookbackDays: 2, research: topicResearch });
  assert.match(await reply(action('set_company_schedule', { kind: 'weekly', weekday: 3 })), /已保存.*每周三 10:00/);
  assert.deepEqual(requests[4].body, { kind: 'weekly', time: '10:00', weekday: 3, enabled: true, research: weeklyResearch });
  changeRoot();
  assert.match(await reply(action('set_topic_daily', { topic: 'AI Agent', time: '08:00' })), /绑定已变化/);
  assert.equal(requests.length, 5);
  assert.equal(await reply('普通问答'), undefined);
  assert.equal(await reply('{"action":"read_daily"}'), undefined);
  assert.match(workbenchActionPrompt('2026-12-13'), /set_topic_daily/);
});
