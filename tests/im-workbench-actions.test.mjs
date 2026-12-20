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
  const context = { channel: 'wechat', channelId: 'bound-account', signal: new AbortController().signal, isCurrent: operations.capture(() => true), messageKey: 'wechat:bound-account:message-1' };
  return { requests, service, confirm: (input, extra) => operations.confirm({ ...context, input, ...extra }), changeRoot: () => { root = { folderToken: 'other-root' }; }, reply: (value, input, extra) => operations.reply(value, { ...context, input, ...extra }) };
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

test('追踪列表合并公司资料与计划，并区分候选项和已追踪公司', async t => {
  const { reply } = await fixture(t, ({ url }) => {
    if (url === '/api/industry/library') return { companies: [{ name: '甲公司', url: 'https://a.feishu.cn/docx/test' }] };
    if (url === '/api/topics') return { items: [{ topic: { question: '芯片动态' }, schedule: { enabled: true, time: '09:00' } }] };
    if (url.includes('schedule')) return { enabled: url.endsWith('daily'), time: '07:30', research };
  });
  const list = await reply(action('list_tracking', { kind: 'company' }));
  assert.match(list, /甲公司.*docx/);
  assert.match(list, /后摩智能.*日报 07:30/);
  assert.match(await reply(action('list_tracking', { kind: 'topic' })), /芯片动态.*09:00/);
});

test('友商分析和资料导入使用真实业务格式，仅接受原文中的资料来源', async t => {
  const { reply, requests, confirm } = await fixture(t, () => ({ id: topicId, direction: '测试', status: 'queued' }));
  const companies = ['后摩智能', '光羽芯辰'];
  assert.match(await reply(action('start_analysis', { companies })), /排队中/);
  assert.equal(requests[0].url, '/api/analysis/tasks');
  assert.ok(requests[0].body.dimensions.length);
  assert.match(await reply(action('start_analysis', { companies: ['甲','甲'] })), /没能确认/);
  const source = 'https://example.org/video.mp4';
  const material = action('import_material', { source, sourceType: 'url' });
  assert.match(await reply(material, '帮我导入'), /请在本条消息/);
  assert.match(await reply(material, '导入 ' + source), /排队中/);
  assert.equal(requests[1].url, '/api/internal-materials');
  const local = '/Users/test/record.mp3';
  const ask = await reply(action('import_material', { sourceType: 'local', source: local }), '导入 ' + local);
  assert.equal(requests.length, 2);
  assert.match(await confirm(ask.match(/确认 \d{6}/)[0]), /排队中/);
  assert.equal(requests[2].body.source, local);
});

test('删除专题必须由原聊天发回一次性确认，模型、其他频道和重复消息均无效', async t => {
  const { requests, reply, confirm } = await fixture(t, ({ url, method }) => {
    if (url === '/api/topics') return { items: [{ topic: { question: '芯片动态', topicId } }] };
    if (method === 'GET') return { scope: new URL(url, 'http://localhost').searchParams.get('scope'), confirmation: 'a'.repeat(64), totalCount: 1, dailyCount: 3 };
    return { status: 'deleted' };
  });
  const preview = await reply(action('delete_document', { kind: 'topic', name: '芯片动态' }));
  assert.match(preview, /日报 3 份/);
  const proof = preview.match(/确认 \d{6}/)[0];
  assert.match(await reply(action('confirm', { proof })), /没能确认/);
  assert.match(await confirm(proof, { channel: 'feishu' }), /无效/);
  assert.equal(requests.length, 2);
  assert.match(await confirm(proof), /已删除/);
  assert.match(await confirm(proof), /无效/);
  assert.equal(requests.length, 3);
  assert.equal(requests[2].url, '/api/topics/' + topicId);
  assert.equal(requests[2].method, 'DELETE');
  assert.equal(requests[2].body.confirmation, 'a'.repeat(64));
});

test('公司删除预览不修改计划，换目录后拒绝确认', async t => {
  const { requests, reply, confirm, changeRoot } = await fixture(t, ({ url }) => url === '/api/industry/library'
    ? { companies: [{ name: '公司A', url: 'https://a.feishu.cn/docx/test' }] }
    : { scope: new URL(url, 'http://localhost').searchParams.get('scope'), confirmation: 'a'.repeat(64), documents: [{}] });
  const preview = await reply(action('delete_document', { kind: 'company', name: '公司A' }));
  assert.match(preview, /保留公司日报/);
  changeRoot();
  assert.match(await confirm(preview.match(/确认 \d{6}/)[0]), /无效/);
  assert.ok(requests.every(r => r.method === 'GET'));
});

test('查询任务和重试均隔离其他目录', async t => {
  const { service, reply, requests } = await fixture(t, () => null);
  const task = { id: topicId, direction: '其他目录', feishuRoot: { folderToken: 'other' }, feishuApp: service.binding.applicationSnapshot() };
  service.store.list = () => [task, { ...task, direction: '本目录', feishuRoot: service.feishuSettings() }];
  service.store.get = () => task;
  const list = await reply(action('list_tasks', {}));
  assert.match(list, /本目录/);
  assert.doesNotMatch(list, /其他目录/);
  assert.match(await reply(action('manage_task', { id: topicId, mode: 'research' })), /找不到/);
  assert.equal(requests.length, 0);
});

test('仅停更一家公司的日报时不关闭整份计划，也不改动其余配置', async t => {
  const { requests, reply } = await fixture(t, ({ method, body }) => method === 'GET'
    ? { enabled: true, time: '08:00', research: { ...research, companies: ['甲', '乙'] } } : body);
  assert.match(await reply(action('set_company_schedule', { kind: 'daily', enabled: false, companies: ['甲'] })), /保留公司：乙/);
  assert.equal(requests[1].method, 'PUT');
  assert.deepEqual(requests[1].body.research, { ...research, companies: ['乙'] });
});

test('以实际计划和 Agent 提交的完整参数为准，不再猜测用户要追加还是替换', async t => {
  const plan = { enabled: true, time: '10:10', research: { ...research, sources: ['全网', '微信公众号'] } };
  const { reply, requests } = await fixture(t, ({ method, body, url }) => {
    if (url === '/api/topics') return { items: [{ topic: { question: 'AI', topicId }, schedule: plan }] };
    return method === 'PUT' ? body : plan;
  });
  const input = '其他的呢？也加一下，去掉不需要的';
  assert.match(await reply(action('list_tracking', { kind: 'topic' }), input), /全网、微信公众号/);
  assert.match(await reply(action('get_schedule', { kind: 'topic', topic: 'AI' }), input), /全网、微信公众号/);
  await reply(action('set_topic_daily', { topic: 'AI', sources: ['全网'], time: '10:42' }), input);
  assert.deepEqual(requests.at(-1).body.research.sources, ['全网']);
  assert.equal(requests.at(-1).body.time, '10:42');
  await reply(action('set_company_schedule', { kind: 'daily', sources: ['全网'] }), input);
  assert.deepEqual(requests.at(-1).body.research.sources, ['全网']);
  assert.equal(requests.at(-1).body.time, '10:10');
});

test('本人确认码只进入私聊，工具结果不含确认码，确认前不写入', async t => {
  const { reply, requests, confirm } = await fixture(t, () => ({ sources: [] }));
  assert.equal(await confirm('取消操作'), undefined);
  let owner;
  const result = await reply(action('change_option', { field: 'sources', mode: 'remove', name: '测试来源' }), '继续', {
    onConfirmation: text => { owner = text; },
  });
  assert.match(result, /尚未执行/);
  assert.doesNotMatch(result, /\d{6}/);
  assert.equal(requests.length, 0);
  assert.match(await confirm(owner.match(/确认 \d{6}/)[0]), /已不在/);
  assert.equal(requests.length, 1);
});
