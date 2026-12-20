import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { createWorkbenchActions, workbenchActionPrompt } from '../server/im-workbench-actions.mjs';

const topicId = 'baf721e5-1b57-449c-93e2-2140798e7ad8';
const research = { companies: ['后摩智能'], dimensions: ['技术路线'], sources: ['全网'], requirements: '' };
const action = (operation, args) => JSON.stringify({ action: 'workbench', operation, args });

async function fixture(t, route, options) {
  const requests = [];
  const app = { profile: 'watch', appId: 'cli_example', ownerOpenId: 'ou_owner' };
  let root = { folderToken: 'current-root' };
  const settings = new Map();
  const service = {
    store: { get: () => undefined, setting: key=>settings.get(key), saveSetting:(key,value)=>settings.set(key,value) },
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
  const url = `http://127.0.0.1:${server.address().port}`;
  const operations = createWorkbenchActions(service,url,options);
  t.after(()=>operations.close());
  const context = { channel: 'wechat', channelId: 'bound-account', signal: new AbortController().signal, isCurrent: operations.capture(() => true), messageKey: 'wechat:bound-account:message-1' };
  return { requests, service, operations, context, url, settings, confirm: (input, extra) => operations.confirm({ ...context, input, ...extra }), changeRoot: () => { root = { folderToken: 'other-root' }; }, reply: (value, input) => operations.reply(value, { ...context, input }) };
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

const setSources = topic=>action('set_topic_daily',{topic,sources:['微信公众号']});
const massInput = '帮我给所有专题日报都加微信公众号';
const done = '已处理';
const mockStep = (...steps) => async () => steps.shift() ?? done;

test('11 个专题沿用单专题指令，模型按每次执行结果继续，保留不同计划，跳过已添加并继续处理失败后的目标',async t=>{
  const items = Array.from({length:11},(_,i)=>({topic:{topicId:topicId.slice(0,-2)+String(i).padStart(2,'0'),question:'专题'+i}}));
  const results = [];
  const f = await fixture(t, ({url,method,body})=>{
    if (url==='/api/topics') return {items};
    const i=items.findIndex(({topic})=>url.includes(topic.topicId));
    if (i<0) return null;
    const time='10:'+String(i).padStart(2,'0');
    if (method==='GET') return {enabled:true,time,lookbackDays:i+1,research:{
      question:'专题'+i,requirements:'要求'+i,sources:['信源'+i,...(i<5?['微信公众号']:[])]}};
    if (i===6) return null;
    return body;
  },{decide:async ({observation})=>{
    results.push(observation.results.at(-1).state);
    return observation.remainingTopics.length ? action('set_topic_daily',{
      topic:observation.remainingTopics[0],sources:['信源0','微信公众号'],time:'08:00',requirements:'别的专题',
    }) : done;
  }});
  const summary = await f.reply(setSources('专题0'),massInput);
  assert.match(summary,/已完成 5，已提交 0，跳过 5，失败 1/);
  assert.match(summary,/失败 .*专题6/);
  assert.equal(results.length,11);
  const puts = f.requests.filter(r=>r.method==='PUT');
  assert.equal(puts.length,6);
  assert.equal(f.requests.filter(r=>r.url==='/api/topics').length,1);
  for(const [ix,{body}] of puts.entries()){
    const i=ix+5;
    assert.equal(body.time,'10:'+String(i).padStart(2,'0'));
    assert.deepEqual(body.research,{question:'专题'+i,requirements:'要求'+i,sources:['信源'+i,'微信公众号']});
    assert.equal(body.lookbackDays,i+1);
  }
  const before=f.requests.length;
  assert.equal(await f.reply(setSources('专题0'),massInput),summary);
  assert.equal(await f.confirm('执行进度'),summary);
  assert.equal(await f.confirm('执行进度',{channel:'feishu'}),undefined);
  const restart=createWorkbenchActions(f.service,f.url,{decide:mockStep()});
  assert.match(await restart.reply(setSources('专题0'),{...f.context,input:massInput}),/已记录 11 项/);
  assert.equal(f.requests.length,before);
  assert.doesNotMatch(JSON.stringify([...f.settings]),/微信公众号|要求|bound-account|专题0/);
});

test('相同消息中的调研、日报、友商分析由 Agent 逐步选择，跨步骤键独立，重复或变相重放停住',async t=>{
  const companies=['甲公司','乙公司'];
  const input='调研甲公司和乙公司，开启日报，再做友商分析';
  const analysis=action('start_analysis',{companies});
  const f=await fixture(t,({method,body})=>method==='POST'?{id:topicId,status:'queued',direction:'测试'}:
    method==='GET'?{enabled:true,time:'09:47',research}:body,
    {decide:mockStep(action('set_company_schedule',{kind:'daily',companies}),analysis,
      action('start_analysis',{companies:[...companies].reverse(),requirements:'再提交'}),analysis)});
  const summary=await f.reply(action('start_company_research',{companies}),input);
  assert.match(summary,/已完成 1，已提交 2/);
  assert.match(summary,/重复操作/);
  assert.deepEqual(f.requests.map(r=>r.method),['POST','GET','PUT','POST']);
  assert.equal(f.requests[0].headers['x-start-briefing-schedules'],undefined);
  assert.deepEqual(f.requests[2].body.research.companies,['后摩智能',...companies]);
  assert.equal(f.requests[2].body.time,'09:47');
  assert.equal(f.requests[3].url,'/api/analysis/tasks');
  assert.notEqual(f.requests[0].headers['idempotency-key'],f.requests[3].headers['idempotency-key']);
});

test('先等待调研结果，失败时拒绝依赖分析，独立的操作可以继续',async t=>{
  for(const status of ['ready','failed']){
    const companies=['甲公司','乙公司'];
    const f=await fixture(t,()=>({id:topicId,status:'running',direction:'测试'}),
      {pollMs:1,decide:mockStep(action('start_analysis',{companies}))});
    let reads=0;
    f.service.store.get=()=>({status:++reads===1?'running':status});
    const result=await f.reply(action('start_company_research',{companies}),'调研甲公司、乙公司，调研完成后再做友商分析');
    assert.equal(f.requests.length,status==='ready'?2:1);
    assert.match(result,status==='ready'?/已完成 2/:/失败 1/);
  }
});

test('连续操作需要人工确认时暂停，确认码不交给模型，确认后继续原任务',async t=>{
  const input='先查公司列表，然后删除甲公司档案，再看日报计划';
  const observed=[];
  const steps=[action('delete_document',{kind:'company',name:'甲公司'}),action('get_schedule',{kind:'daily'})];
  const f=await fixture(t,({url,method})=>{
    if(url==='/api/industry/library')return {companies:[{name:'甲公司',url:'https://a.feishu.cn/docx/test'}]};
    if(url.startsWith('/api/document-deletions/'))return method==='GET'?
      {scope:new URL(url,'http://local').searchParams.get('scope'),documents:[{}],confirmation:'s'.repeat(64)}:{status:'deleted'};
    return {time:'10:00',enabled:true,research};
  },{decide:async args=>{observed.push(JSON.stringify(args));return steps.shift()??done;}});
  const prompt=await f.reply(action('list_tracking',{kind:'company'}),input);
  const proof = prompt.match(/确认 \d{6}/)?.[0];
  assert.ok(proof,prompt);
  assert.ok(!f.requests.some(r=>r.method==='DELETE'));
  assert.match(await f.confirm(proof,{channel:'feishu'}),/无效/);
  const summary=await f.confirm(proof);
  assert.match(summary,/已删除/);
  assert.match(summary,/计划查询/);
  assert.ok(observed.every(r=>!r.includes(proof)&&r.includes(input)));
  assert.match(await f.confirm(proof),/无效/);
  assert.equal(f.requests.filter(r=>r.method==='DELETE').length,1);
});

test('后台执行释放消息队列，进度仅对原绑定可见，绑定切换后不再派发操作或回传结果',async t=>{
  const gate = Promise.withResolvers();
  const f=await fixture(t,({url,method,body})=>url==='/api/topics'?{items:[{topic:{topicId,question:'芯片'}}]}:
    method==='GET'?{enabled:true,time:'10:20',research:{question:'芯片',sources:['全网'],requirements:''}}:body,
    {backgroundMs:1,decide:()=>gate.promise});
  let deferred;
  const response=await f.operations.reply(setSources('芯片'),{...f.context,input:massInput,
    lifetime:new AbortController().signal,defer:result=>{deferred=result;}});
  assert.match(response,/后台/);
  assert.match(await f.confirm('执行进度'),/正在执行/);
  assert.equal(await f.confirm('执行进度',{channelId:'other'}),undefined);
  f.changeRoot();
  gate.resolve(setSources('其他'));
  assert.equal(await deferred,undefined);
  assert.ok(f.requests.every(r=>!r.url.includes('其他')));
});

test('单个受信消息仍只接受一个原有操作，数据内嵌的写入请求无效',async t=>{
  const f=await fixture(t,()=>({items:[]}),{decide:mockStep(action('start_company_research',research))});
  assert.match(await f.reply(action('list_tracking',{kind:'topic'}),'查询所有专题和日报'),/授权/);
  assert.equal(f.requests.length,1);
  assert.match(await f.reply(action('batch',{steps:[]}),massInput),/没能确认/);
  assert.match(await f.reply(action('set_topic_daily',{all:true}),massInput),/没能确认/);
});

test('确认后的资料导入仍按回执显示已提交，不能把排队当完成',async t=>{
  const local='/Users/test/record.mp3';
  const f=await fixture(t,({method})=>method==='POST'?{id:topicId,status:'queued',direction:'资料'}:{items:[]},
    {decide:mockStep(action('list_documents',{kind:'internal'}))});
  const prompt=await f.reply(action('import_material',{sourceType:'local',source:local}),'导入 '+local+'，然后查看资料列表');
  assert.equal(f.requests.length,0);
  const summary=await f.confirm(prompt.match(/确认 \d{6}/)[0]);
  assert.match(summary,/已提交 1/);
  assert.match(summary,/提交 · 导入资料 · 任务 ID/);
  assert.equal(f.requests[0].body.source,local);
  assert.equal(f.requests.length,2);
});
