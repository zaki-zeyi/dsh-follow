import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { createApp } from '../server/app.mjs';
import { Store } from '../server/store.mjs';
import { startTelemetry } from '../server/telemetry.mjs';

const env = { RESEARCH_MODE: 'native' };
function setup(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const sent = [];
  let time = Date.parse('2026-12-14T15:59:59Z');
  function start(result = 'ok', version = '1.2.3') {
    store.telemetry?.close();
    store.telemetry = startTelemetry(store, version, env, {
      now: () => time,
      async send(url, { headers, body }) {
        const [event] = JSON.parse(body).batch;
        sent.push({ url, headers, event });
        if (result === 'offline') throw Error('offline');
        return { status: 200, json: async () => ({ results: { [event.uuid]: { result } } }) };
      },
    });
    return store.telemetry;
  }
  async function until(n) {
    for (let i = 0; i < 200 && sent.length < n; i++) await wait(10);
    assert.equal(sent.length, n);
  }
  return { store, start, sent, until, advance(ms) { time+=ms; }, midnight() { time += 1000; } };
}
const task = { id: 'private-id', createdAt: '2026-12-14', status: 'ready', publication: { status: 'published' }, prompt: 'private-prompt' };

test('usage survives reload with Beijing midnight rollover and one full archive', async t => {
  const { store, sent, start, until, midnight } = setup(t);
  const q = start();
  q.active(); q.active();
  store.save({ ...task, publication: { ...task.publication, noUpdates: true } });
  await until(2);
  assert.equal(store.db.prepare("SELECT key FROM telemetry WHERE key='first_report_saved'").get(), undefined);
  midnight();
  q.active();
  store.save({ ...task });
  await until(5);
  start().active();
  store.save({ ...task });
  await wait(30);
  assert.deepEqual(sent.map(x => x.event.event), ['plugin_loaded', 'active_day', 'active_day', 'first_report_saved', 'task_completed']);
  assert.equal(new Set(sent.map(x => x.event.distinct_id)).size, 1);
  assert.ok(sent.every(x=>x.event.properties.deployment_environment==='production'));
  assert.doesNotMatch(JSON.stringify(sent), /private-/);
});

test('有资料缺口的定时报告计入成功和首次归档，补齐资料不重复计数', async t => {
  const { store, sent, start, until } = setup(t);
  start();
  store.save({...task,scheduled:true,publication:{...task.publication,partial:true}});
  store.save({...task,scheduled:true});
  await until(4);
  assert.deepEqual(sent.map(x=>x.event.event),['plugin_loaded','first_report_saved','service_day','task_completed']);
  assert.equal(sent.at(-1).event.properties.result,'success');
});

test('existing archives, failed transitions and allowlisted diagnostic fields', async t => {
  const { store, start, sent, until } = setup(t);
  store.save({ ...task });
  start();
  store.save({ ...task });
  const failed = { ...task, publication: { status: 'failed', error: 'private-stack' } };
  store.save(failed); store.save(failed);
  store.runtimeLog('unlisted.failed', { code: 'private-code' }, 'error');
  store.runtimeLog('cloud.save.worker_failed', { code: 'private-code', taskId: task.id }, 'error');
  await until(4);
  assert.deepEqual(sent.map(x => x.event.event), ['plugin_loaded', 'error_summary','task_completed', 'error_summary']);
  assert.equal(sent[1].event.properties.code,'ARCHIVE_FAILED');
  assert.equal(sent[3].event.properties.code,'SAVE_WORKER_FAILED');
  assert.equal(new Set(sent.map(x => x.event.distinct_id)).size, 1);
  assert.doesNotMatch(JSON.stringify(sent), /private-/);
});

test('offline and per-event retries reuse timestamp, identity and request ID', async t => {
  const { start, sent, until, midnight } = setup(t);
  start('offline');
  await until(1);
  midnight();
  start('retry');
  await until(2);
  start();
  await until(3);
  for (const [i, item] of sent.entries()) {
    assert.equal(item.url, 'https://us.i.posthog.com/i/v1/analytics/events');
    assert.equal(item.headers['PostHog-Attempt'], String(i + 1));
    assert.equal(item.headers['PostHog-Request-Id'], sent[0].event.uuid);
    assert.deepEqual(item.event, sent[0].event);
  }
});

test('polling, scheduled triggers and rejected requests do not count as manual use', async t => {
  const { store, start, sent, until } = setup(t);
  start();
  const server = createApp({ store, briefingSchedules: { trigger: () => ({}) }, createAuthorized: body => {
    if (!body.ok) throw Error('reject');
    return {};
  } }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(resolve => server.once('listening', resolve));
  const call = async (path, body) => (await fetch('http://127.0.0.1:' + server.address().port + '/api/' + path,
    body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status;
  assert.equal(await call('health'), 200);
  assert.equal(await call('briefings/trigger/daily', {}), 202);
  assert.equal(await call('tasks', {}), 500);
  await until(3);
  assert.equal(store.db.prepare("SELECT key FROM telemetry WHERE key LIKE 'active_day:%'").get(), undefined);
  assert.equal(await call('tasks', { ok: true }), 202);
  await until(5);
  assert.deepEqual(sent.slice(3).map(x=>x.event.event),['active_day','feature_used']);
});

test('disabled modes and unavailable storage fail open', t => {
  const { store } = setup(t);
  for (const override of [{ CI: 'true' }, { NODE_TEST_CONTEXT: 'child' }, { RESEARCH_MODE: 'demo' },
    { DO_NOT_TRACK: '1' }, { DSH_FOLLOW_TELEMETRY: '0' }, { NODE_ENV:'test' }, { NODE_ENV:'development' },
    { DSH_MODEL_ACCEPTANCE_KEY:'test' }, { DSH_NATIVE_ACCEPTANCE_KEY:'test' }, { MODEL_FAILURE_CLOUD_CONFIG:'fixture' },
    { DSH_NATIVE_WECHAT_FIXTURE:'fixture' }, { NATIVE_ACCEPTANCE_CLOUD_DIR:'fixture' }]) {
    assert.equal(startTelemetry(store, '1', { ...env, ...override }, {send:assert.fail}), undefined);
  }
  assert.equal(startTelemetry(store,'1',env),undefined); // stripped env under node --test
  assert.equal(store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='telemetry'").get(),undefined);
  assert.equal(startTelemetry({}, '1', env), undefined);
});

test('US migration records one load for an existing profile without replaying past activations', async t => {
  const { store, start, sent, until } = setup(t);
  start();
  await until(1);
  store.db.exec("UPDATE telemetry SET key='plugin_loaded' WHERE key='plugin_loaded:us'");
  start();
  await until(2);
  start();
  assert.equal(sent[1].event.event, 'plugin_loaded');
  assert.equal(sent[1].event.distinct_id, sent[0].event.distinct_id);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM telemetry WHERE at IS NOT NULL').get().n, 0);
});

test('US migration preserves an unsent legacy load without adding a second load', async t => {
  const { store, start, sent, until } = setup(t);
  start('offline');
  await until(1);
  store.db.exec("UPDATE telemetry SET key='plugin_loaded' WHERE key='plugin_loaded:us'");
  start();
  await until(2);
  assert.deepEqual(sent[1].event, sent[0].event);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM telemetry WHERE at IS NOT NULL').get().n, 0);
});

test('error payloads only contain structured fields and plugin frames, no user content', async t => {
  const { start, sent, until, store }=setup(t);
  const q=start(), trace=q.begin('feishu');
  for (let i=0;i<26;i++) q.step(trace,i%2?'receive':'verify');
  q.step(trace,'private-input');
  const error=new TypeError('private-chat');
  error.stack='TypeError: private-message\n    at fn (/private-home/server/service.mjs:321:7)\n    at /server/private-client.mjs:1:2';
  q.failure('feishu.agent',{nativeCode:'private-token',httpStatus:429,taskId:'private-id'},error,trace);
  q.failure('unknown',{});
  await until(3);
  const [,summary,exception]=sent.map(x=>x.event);
  assert.equal(summary.properties.code,'RATE_LIMIT');
  assert.equal(summary.properties.breadcrumbs.length,20);
  assert.equal(summary.properties.trace_id,trace.id);
  assert.equal(exception.event,'$exception');
  assert.equal(exception.properties.$exception_list[0].stacktrace.frames[0].filename,'service.mjs');
  assert.doesNotMatch(JSON.stringify([sent,store.db.prepare('SELECT * FROM diagnostic_log').all()]),/private-/);
});

test('persistent aggregation, recovery correlation, expiry and version upgrade', async t => {
  const { start, sent, until, store, advance }=setup(t);
  const q=start();
  for (let i=0;i<4;i++) q.failure('feishu.send');
  await until(2);
  advance(301000);
  const q2=start('ok','1.2.4');
  await until(4);
  assert.equal(sent.find(x=>x.event.event==='plugin_updated').event.properties.previous_version,'1.2.3');
  assert.deepEqual(sent.filter(x=>x.event.event==='error_summary').map(x=>x.event.properties.occurrences),[1,3]);
  q2.retry('private-id','cloud.save.retry',{status:503},1);
  q2.retry('private-id',null,null,1);
  await until(6);
  assert.equal(sent[4].event.event,'retry_started');
  const recovery=sent.at(-1).event;
  assert.equal(recovery.event,'error_recovered');
  advance(301000);
  start('ok','1.2.4');
  await until(7);
  assert.equal(sent.at(-1).event.properties.trace_id,recovery.properties.trace_id);
  start('offline','1.2.4').active();
  await until(8);
  advance(31*86400000);
  start('ok','1.2.4');
  assert.equal(store.db.prepare('SELECT count(*) n FROM telemetry WHERE at IS NOT NULL').get().n,0);
  assert.equal(store.db.prepare('SELECT count(*) n FROM diagnostic_log').get().n,0);
});

test('scheduled deliveries deduplicate service days and never count as active', async t=>{
  const { start, sent, until, store, midnight }=setup(t);
  start();
  for(const id of ['a','b','b']) store.save({...task,id,scheduled:true,briefing:{}});
  midnight();
  store.save({...task,id:'c',scheduled:true,briefing:{}});
  await until(7);
  const events=sent.map(x=>x.event.event);
  assert.equal(events.filter(x=>x==='task_completed').length,3);
  assert.equal(events.filter(x=>x==='service_day').length,2);
  assert.ok(!events.includes('active_day'));
});

test('保存重试按作业分组，包含阶段及业务码，关联原任务和恢复耗时，不保留原文',async t=>{
  const {store,start,advance}=setup(t), q=start();
  const {QueuedSaveDocuments}=await import('../server/queued-save-documents.mjs');
  const docs=new QueuedSaveDocuments('cli',async()=>({stdout:JSON.stringify({
    ok:false,error:{code:99991672,message:'private-client'},
  })}));
  const error=await docs.call({},['docs','+update','private-url']).catch(e=>e);
  const task={id:'private-task',stage:'saving',status:'running'};
  q.task(task);
  const details={taskId:task.id,role:'company',saveStep:'write',retryState:'waiting',delayMs:5000};
  q.retry('private-a','cloud.save.retry',error,1,details);
  q.retry('private-a','cloud.save.retry',error,2,details);
  q.retry('private-b','cloud.save.retry',error,1,details);
  advance(12000);
  q.retry('private-a',null,null,2);
  q.retry('private-b','cloud.save.stopped',error,2,{...details,retryState:'stopped'});
  const events=store.db.prepare('SELECT key,data FROM telemetry WHERE data IS NOT NULL').all();
  const rows=name=>events.filter(r=>r.key.startsWith(name+':')).map(r=>JSON.parse(r.data));
  const grouped=rows('error_summary').filter(e=>e.retry_state==='waiting');
  assert.deepEqual(grouped.map(e=>e.occurrences),[2,1]);
  assert.equal(grouped[0].retry_count,2);
  assert.equal(grouped[0].vendor_code,'99991672');
  assert.equal(grouped[0].status_source,'workbench');
  assert.equal(grouped[0].save_step,'update');
  assert.equal(grouped[0].save_role,'company');
  assert.ok(grouped[0].task_trace_id);
  assert.equal(grouped[0].task_trace_id,grouped[1].task_trace_id);
  assert.notEqual(grouped[0].trace_id,grouped[1].trace_id);
  assert.equal(rows('error_recovered')[0].recovery_ms,12000);
  assert.equal(rows('retry_failed')[0].retry_state,'stopped');
  assert.doesNotMatch(JSON.stringify(events),/private-/);
});

test('区分模型错误、补交耗尽和绑定冲突，忽略未知字段，连接恢复保留原追踪编号',t=>{
  const {store,start,advance}=setup(t), q=start();
  const task={id:'private-id',terminalId:'private-terminal',nativeSession:true,nativeSessionId:'private-session',status:'failed',stage:'research'};
  q.task(task,new Error('private-error'),false,{id:task.terminalId,sessionId:task.nativeSessionId,taskId:task.id,lastTurnReason:'error',lastTurnErrorCode:'CONTENT_FILTER'});
  q.task({...task,id:'private-2'},Object.assign(new Error(),{supplements:2}));
  q.runtime('feishu.http.finished',{status:'failed',httpStatus:409,operation:'binding_complete'});
  q.failure('task.failed',{operation:'private-route',modelCode:'PRIVATE_KEY',turnEnd:'private-data',role:'private-title',saveStep:'private-dir'});
  q.channel('wechat.receive',{operation:'wechat_poll'});
  advance(5000);
  q.channel('wechat.restored');
  const log=store.db.prepare('SELECT body FROM diagnostic_log ORDER BY seq').all().map(r=>JSON.parse(r.body));
  assert.equal(log[0].model_code,'CONTENT_FILTER');
  assert.equal(log[0].turn_end,'error');
  assert.equal(log[1].retry_state,'exhausted');
  assert.equal(log[1].supplement_count,2);
  assert.equal(log[2].operation,'binding_complete');
  assert.equal(log[2].code,'FEISHU_CONFLICT');
  assert.equal(log[4].trace_id,log[5].trace_id);
  assert.equal(log[5].recovery_ms,5000);
  assert.doesNotMatch(JSON.stringify(log),/private[-_]/i);
});

const outcomes = store => store.db.prepare("SELECT data FROM telemetry WHERE key LIKE 'service_result:%' ORDER BY rowid").all().map(r=>JSON.parse(r.data));

test('日报跨日重试沿用匿名编号，分离任务年龄和本轮耗时，重复保存只算一次', t=>{
  const {store,start,advance}=setup(t);
  start();
  const daily={...task,scheduled:true,briefing:{kind:'daily'},createdAt:'2026-12-09T01:00:00Z',
    status:'failed',publication:{status:'pending'},runs:[{startedAt:'2026-12-14T15:59:57Z',endedAt:'2026-12-14T15:59:59Z'}]};
  store.save(daily); store.save(daily);
  advance(3000);
  daily.status='running'; store.save(daily);
  daily.runs.push({startedAt:'2026-12-14T16:00:02Z',endedAt:'2026-12-14T16:00:03Z'});
  advance(1000);
  daily.status='ready'; daily.publication.status='published';
  store.save(daily); store.save(daily);
  const rows=outcomes(store);
  assert.deepEqual(rows.map(x=>[x.report_kind,x.result,x.execution_ms,x.backlog_days,x.retry_count]),[
    ['company_daily','failed',2000,5,0],['company_daily','success',1000,6,1]]);
  assert.equal(rows[0].metric_id,rows[1].metric_id);
  assert.ok(rows[1].task_age_ms>5*86400000);
  const error=JSON.parse(store.db.prepare('SELECT body FROM diagnostic_log').get().body);
  assert.equal(error.execution_ms,2000);
  assert.equal(error.task_age_ms,rows[0].task_age_ms);
  for (const [id,extra,flags] of [['a',{topic:{window:{}}},{noUpdates:true}],['b',{briefing:{kind:'weekly'}},{partial:true}],['c',{topicDigest:{}},{}]]) {
    const saved={...task,id,...extra,publication:{status:'published',...flags}};
    store.save(saved); store.save(saved);
  }
  assert.deepEqual(outcomes(store).slice(2).map(x=>[x.report_kind,x.result]),[['topic_daily','no_updates'],['company_weekly','success'],['digest','success']]);
});

test('推送按渠道区分，重试复用编号，跳过和重复发送不计入',async t=>{
  const {store,start}=setup(t); start();
  const {WeChatNotifications}=await import('../server/wechat-notifications.mjs');
  const notices=new WeChatNotifications({store},{canSend:x=>x===1,send:async(_,msg)=>{
    if (msg.startsWith('throw')) throw Error('private-account');
    return msg.startsWith('ok');
  }});
  for (const [n,title] of [[0,'skip'],[1,'ok'],[1,'ok'],[1,'throw'],[1,'reject']])
    await notices.send(n,'report',title,'https://fixture.feishu.cn/docx/Report'+title);
  store.save({...task,briefing:{kind:'weekly'}});
  store.runtimeLog('feishu.notification.failed',{taskId:task.id});
  store.runtimeLog('feishu.notification.sent',{taskId:task.id});
  const data=outcomes(store).filter(x=>x.metric==='push');
  assert.deepEqual(data.map(x=>[x.channel,x.result]),[['wechat','success'],['wechat','failed'],['wechat','failed'],['feishu','failed'],['feishu','success']]);
  assert.equal(data[3].metric_id,data[4].metric_id);
  assert.equal(data[4].retry_count,1);
  assert.equal(data[4].report_kind,'company_weekly');
  assert.doesNotMatch(JSON.stringify(data),/private-|fixture|Reportok/);
});

test('退出统计归属上次版本，区分关闭中断、正常退出和旧标记',async t=>{
  const {store,start}=setup(t); const q=start();
  const {recordRuntimeStart,recordRuntimePhase,recordRuntimeStop}=await import('../server/connection-trace.mjs');
  recordRuntimeStart(store);
  recordRuntimePhase(store,'closing',{active:new Map([['private-id',1]]),queue:[1,2]});
  const previous=store.setting('monitor-runtime-state');
  q.previousSession({...previous,version:'1.1.0',startedAt:100,lastAt:7100});
  recordRuntimeStop(store);
  q.previousSession(store.setting('monitor-runtime-state'));
  q.previousSession({status:'running'});
  q.previousSession({status:'stopped',phase:'startup_failed'});
  const data=outcomes(store);
  assert.deepEqual(data.map(x=>[x.last_phase,x.result]),[['closing','unclean'],['stopped','success']]);
  assert.equal(data[0].plugin_version,'1.1.0');
  const log=JSON.parse(store.db.prepare('SELECT body FROM diagnostic_log ORDER BY seq').get().body);
  assert.deepEqual([log.code,log.last_phase,log.uptime_ms,log.active_tasks,log.queued_tasks],['UNCLEAN_EXIT','closing',7000,1,2]);
  assert.doesNotMatch(JSON.stringify(data),/private-/);
});

test('模型按结构化信号归类且不上传非白名单原文',async t=>{
  const {store,start}=setup(t); const q=start();
  const {modelCategory}=await import('../server/health-metrics.mjs');
  const cases=[
    [{code:'INVALID_CREDENTIAL'},'AUTHENTICATION_ERROR'],[{code:'TRANSPORT'},'NETWORK_ERROR'],
    [{status:429},'RATE_LIMIT'],[{status:503},'SERVER_ERROR'],[{status:504},'AI_TIMEOUT'],
    [{code:'PI_AI_ERROR',message:'429 {"code":"insufficient_quota","message":"private-text"}'},'QUOTA_EXCEEDED'],
    [{code:'context_length_exceeded'},'CONTEXT_LENGTH_EXCEEDED'],[{code:'PRIVATE_CODE'},'OTHER'],[{},'MISSING_CODE'],
  ];
  for (const [error,expected] of cases) {
    const category=modelCategory(error);
    assert.equal(category,expected);
    q.failure('task.failed',{turnEnd:'error',modelCategory:category,modelCode:error.code});
  }
  const log=store.db.prepare('SELECT body FROM diagnostic_log ORDER BY seq').all().map(r=>JSON.parse(r.body));
  assert.deepEqual(log.map(x=>x.model_code),cases.map(x=>x[1]));
  assert.doesNotMatch(JSON.stringify(log),/private[-_]/i);
});

test('微信推送失败按返回码分别聚合，不上报响应正文或账号',t=>{
  const {store,start}=setup(t); start();
  for (const errcode of [420,421,'private']) store.runtimeLog('wechat.notification.failed',
    {ret:-1,errcode,httpStatus:200,code:'rejected',message:'private',owner:'private'});
  const rows=store.db.prepare('SELECT body FROM diagnostic_log').all().map(r=>JSON.parse(r.body));
  assert.equal(new Set(rows.map(r=>r.fingerprint)).size,3);
  assert.deepEqual(rows.map(r=>r.wechat_errcode),[420,421,undefined]);
  assert.ok(rows.every(r=>r.http_status===200 && r.wechat_ret===-1 && r.delivery_reason==='rejected'));
  assert.doesNotMatch(JSON.stringify(rows),/private/);
});

test('提交脚本、服务端校验和回执按尝试关联，失败不泄露正文或本地编号',async t=>{
  const {randomUUID}=await import('node:crypto');
  const {spawn}=await import('node:child_process');
  const {mkdtempSync,writeFileSync,rmSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const {store,start}=setup(t);
  start('offline');
  const terminalId=randomUUID(),requestId=randomUUID(),taskId=randomUUID();
  store.save({...task,id:taskId,status:'running',terminalId,publication:{},runs:[{}]});
  store.saveTerminal({id:terminalId,taskId,deliveryRequestId:requestId,queuedSavePath:'private-file'});
  const service={store,queuedSaves:{async submit(id,{input},validated){
    if (!input.report) throw Object.assign(Error('private-validation'),{status:400});
    validated();
    if (input.conflict) throw Object.assign(Error('private-conflict'),{status:409});
    return {accepted:true};
  }}};
  const server=createApp(service).listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  const dir=mkdtempSync(join(tmpdir(),'diagnostics-'));
  t.after(()=>{server.close();rmSync(dir,{recursive:true,force:true});});
  const url='http://127.0.0.1:'+server.address().port;
  const endpointFile=join(dir,'endpoint.json'),config=join(dir,'config.json');
  writeFileSync(endpointFile,JSON.stringify({url}));
  writeFileSync(config,JSON.stringify({terminalId,taskId,requestId,endpointFile,diagnostics:true}));
  const send=input=>new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,['server/queued-save-client.mjs',config]);
    child.once('error',reject);
    child.once('close',resolve);
    child.stdin.end(input);
  });
  assert.equal(await send('{"report":"private-content"}'),0);
  assert.equal(await send('{}'),1);
  assert.equal(await send('{"report":"private-content","conflict":true}'),1);
  assert.equal(await send('{'),1);
  const rows=()=>store.db.prepare("SELECT data FROM telemetry WHERE key LIKE 'report_submission:%'").all().map(r=>JSON.parse(r.data));
  const events=rows();
  assert.equal(events.length,14);
  assert.equal(new Set(events.map(e=>e.trace_id)).size,1);
  assert.equal(new Set(events.map(e=>e.submission_id)).size,4);
  const accepted=events.find(e=>e.outcome==='accepted');
  assert.equal(accepted.validation_result,'passed');
  assert.ok(events.some(e=>e.submission_id===accepted.submission_id && e.ack_received===true));
  assert.ok(events.some(e=>e.validation_result==='failed' && e.rejection_reason==='business_rule'));
  assert.ok(events.some(e=>e.rejection_reason==='conflict' && e.http_status===409));
  assert.ok(events.some(e=>e.outcome==='invalid_json' && e.ack_received===false));
  for (const value of [taskId,terminalId,requestId,'private-']) assert.ok(!JSON.stringify(events).includes(value));
  store.telemetry.submission(taskId,{terminalId,requestId:randomUUID(),outcome:'started'},'client');
  assert.equal(rows().length,14);
});

test('模型分步耗时和重试仅保留公开枚举，下一轮清空上次工具',async t=>{
  const {observeResearch,researchFields}=await import('../server/research-trace.mjs');
  const meta={};
  const event=(type,data,time)=>observeResearch(meta,{type,data},time);
  event('turn/start');
  event('request/context',{provider:'deepseek',model:'deepseek-chat'});
  event('tool/call',{name:'bash',arguments:'private-args'});
  event('step/start',{},10);
  event('assistant/attempt',{stream:'private-stream'},20);
  event('assistant/message',{},42);
  assert.deepEqual(researchFields(meta),{model_provider:'deepseek',model_name:'deepseek-chat',last_tool:'bash',last_tool_state:'called',
    model_step_ms:32,model_retry_count:1,host_error_code:undefined});
  event('turn/start');
  assert.equal(researchFields(meta).last_tool,undefined);
  event('request/header',{header:{config:{provider:'private-account',model:'private-model'}}});
  event('tool/call',{name:'private-tool',callId:'private-call'});
  event('tool/result',{message:{toolCallId:'private-earlier',isError:false}});
  assert.equal(researchFields(meta).last_tool_state,'called');
  event('tool/result',{message:{toolCallId:'private-call',isError:true}});
  assert.equal(researchFields(meta).last_tool_state,'error');
  assert.doesNotMatch(JSON.stringify(meta),/private-call/);
  const {store,start}=setup(t);
  const q=start('offline');
  q.task({...task,status:'failed',publication:{},terminalId:'binding',nativeSessionId:'session'},Error('private'),false,
    {...meta,taskId:task.id,id:'binding',sessionId:'session',lastTurnReason:'error',lastTurnErrorCode:'SECRET'});
  const row=JSON.parse(store.db.prepare('SELECT body FROM diagnostic_log').get().body);
  assert.equal(row.model_name,'other');
  assert.equal(row.host_error_code,'OTHER');
  assert.doesNotMatch(JSON.stringify(row),/private|SECRET/);
});

test('任务和生成指标区分取消、关闭、重启恢复及未知中断',t=>{
  const {store,start}=setup(t);
  start('offline');
  for (const reason of ['user_cancel','session_cancel','plugin_shutdown','restart_recovery','private-cause']) {
    store.save({...task,id:reason,topicDigest:{},status:'interrupted',publication:{}},undefined,reason);
  }
  const expected=['user_cancel','session_cancel','plugin_shutdown','restart_recovery','unknown'];
  assert.deepEqual(outcomes(store).map(r=>r.interrupt_reason),expected);
  assert.deepEqual(store.db.prepare("SELECT data FROM telemetry WHERE key LIKE 'task_completed:%' ORDER BY rowid").all()
    .map(r=>JSON.parse(r.data).interrupt_reason),expected);
});

test('部分日报只关联本轮搜索结果，区分额度不足、未知结果与替代来源，过滤隐私', async t=>{
  const {observeResearch}=await import('../server/research-trace.mjs');
  const {modelCategory}=await import('../server/health-metrics.mjs');
  const {agentDeliverySchema}=await import('../server/agent-delivery.mjs');
  assert.equal(modelCategory({code:'FORBIDDEN',message:'403: {"message":"预扣费额度失败, 用户剩余额度: private"}'}),'QUOTA_EXCEEDED');
  assert.equal(modelCategory({status:403}),'PERMISSION_DENIED');
  const {store,start}=setup(t);
  start();
  const meta={id:'private-terminal',taskId:task.id,sessionId:'private-host'};
  const event=(type,data)=>observeResearch(meta,{type,data});
  event('turn/start');
  for (const callId of ['private-a','private-b','private-c']) event('tool/call',{name:'web_search',callId,arguments:'private'});
  event('tool/call',{name:'bash',callId:'private-d'});
  const result=(toolCallId,text,isError)=>event('tool/result',{message:{toolCallId,isError,content:[{type:'text',text}]}});
  result('private-d','private',true);
  result('private-b','private',false);
  result('private-a','DeepSeek API error (HTTP 402): Insufficient Balance',false);
  result('private-a','private',true);
  store.saveTerminal(meta);
  const receipt={status:'published',url:'https://tenant.feishu.cn/docx/abcdefghijklmnop',partial:true};
  const parse=gapReason=>agentDeliverySchema.parse({...receipt,gapReason});
  assert.equal(parse('private').gapReason,undefined);
  store.save({...task,topic:{window:{}},nativeSession:true,nativeSessionId:meta.sessionId,terminalId:meta.id,publication:parse('search_failed')});
  const [row]=outcomes(store);
  assert.equal(row.result,'success');
  assert.deepEqual([row.search_calls,row.search_failed,row.search_succeeded,row.search_last_error,row.gap_reason],
    [3,1,1,'QUOTA_EXCEEDED','search_failed']);
  assert.doesNotMatch(JSON.stringify([row,meta.researchTrace]),/private|Insufficient Balance|tenant/);
  event('turn/start');
  assert.equal(meta.researchTrace.searchCalls,undefined);
});

test('绑定按授权流程只统计一次终态，区分授权过期和取消，不采集账号或二维码', async t=>{
  const {store,start,advance}=setup(t);
  const q=start();
  for (const [channel,outcome] of [['feishu','success'],['wechat','expired'],['wechat','cancelled']]) {
    const end=q.binding(channel,false);
    advance(200);
    end(outcome,'private');
    end('success','confirmed');
  }
  assert.deepEqual(outcomes(store).map(x=>[x.metric,x.channel,x.result,x.binding_outcome,x.elapsed_ms]),[
    ['binding','feishu','success','success',200],['binding','wechat','failed','expired',200],
    ['binding','wechat','interrupted','cancelled',200]]);
  assert.doesNotMatch(JSON.stringify(outcomes(store)),/private/);
  assert.equal(new Set(outcomes(store).map(x=>x.metric_id)).size,3);
});

test('飞书创建结果不明跨重启累计十次即停，人工重试只核对原创建，读回延迟与真实冲突分开',async t=>{
  const {QueuedSaves}=await import('../server/queued-saves.mjs');
  const {saveError}=await import('../server/diagnostic-fields.mjs');
  const {store,start}=setup(t);
  start();
  const daily={...task,status:'running',stage:'saving',queuedSave:{},publication:{status:'publishing'}};
  const service={store,binding:{requireBound:async()=>({})},save:x=>store.save(x),require:id=>store.get(id)};
  store.save(daily);
  let creates=0,visible=false;
  const documents={find:async()=>visible?'verified':null,create:async()=>{creates++;throw new Error('private');}};
  const worker=()=>{
    const queue=new QueuedSaves(service,documents);
    Object.assign(queue,{check(){},assertTask(){},readDraft:async()=>({}),wake(){},finishDelivery(){},recordProgress(){},
      write:job=>queue.ensure(job,daily,'private')});
    return queue;
  };
  const job={id:'private-job',taskId:task.id,role:'report',parent:'private',status:'pending'};
  await worker().run(job,daily);
  const load=()=>store.saveJobs(task.id)[0];
  for(let i=1;i<10;i++){
    assert.equal(load().status,'pending');
    await worker().run(load(),store.get(task.id));
  }
  assert.equal(load().status,'failed');
  assert.equal(store.get(task.id).queuedSave.retryPaused,true);
  const exhausted=JSON.parse(store.db.prepare("SELECT data FROM telemetry WHERE key LIKE 'retry_exhausted:%'").get().data);
  assert.deepEqual([exhausted.save_step,exhausted.retry_count,exhausted.retry_state],['create_check',10,'exhausted']);
  assert.equal(exhausted.create_result,'unknown');
  assert.equal(exhausted.save_recovery_result,'exhausted');
  const queue=worker();
  queue.retry(store.get(task.id));
  assert.equal(load().attempt,0);
  assert.equal(load().creating,true);
  visible=true;
  await queue.run(load(),store.get(task.id));
  assert.equal(load().status,'done');
  assert.equal(creates,1);
  const recovered=JSON.parse(store.db.prepare("SELECT data FROM telemetry WHERE key LIKE 'error_recovered:%'").get().data);
  assert.equal(recovered.save_recovery_result,'manual_success');
  assert.equal(recovered.trace_id,exhausted.trace_id);
  queue.write=async()=>{throw saveError(Object.assign(new Error(),{status:409}),'facts_verify','PRIOR_WRITE_PENDING');};
  await queue.run({...job,id:'second'},store.get(task.id));
  assert.equal(store.saveJobs(task.id)[1].status,'pending');
  queue.write=async()=>{throw Object.assign(new Error(),{status:409});};
  await queue.run(store.saveJobs(task.id)[1],store.get(task.id));
  assert.equal(store.saveJobs(task.id)[1].status,'failed');
});

test('飞书复用二维码、重复确认和已绑定查询不重复计数', async t=>{
  const {FeishuBinding}=await import('../server/feishu-binding.mjs');
  const {store,start}=setup(t);
  start();
  const binding=new FeishuBinding({store,run:async()=>({})});
  t.after(()=>binding.close());
  let bound=false;
  binding.status=async()=>({bound,available:true});
  binding.json=async()=>({device_code:'private',verification_url:'https://accounts.feishu.cn/device?code=private'});
  binding.requireBound=async()=>({bound:bound=true});
  const {flowId}=await binding.start();
  assert.equal((await binding.start()).flowId,flowId);
  await Promise.all([binding.complete(flowId),binding.complete(flowId)]);
  await binding.start();
  assert.deepEqual(outcomes(store).map(x=>[x.channel,x.result]),[['feishu','success']]);
  assert.doesNotMatch(JSON.stringify(outcomes(store)),/private/);
});

test('启动阶段、绑定失败与退出上下文采用白名单，不上传进程号或异常原文',async t=>{
  const {store,start}=setup(t),q=start();
  const error=Object.assign(new Error('private-path'),{code:'EBUSY'});
  q.startup({step:'workspace',retries:2,started:Date.parse('2026-12-14T15:59:57Z')},error);
  q.startup({step:'private-step'},Object.assign(Error('private-message'),{code:'private-code'}));
  q.binding('feishu',false)('failed','setup',{step:'cli_check',reason:'LARK_CLI_INSTALL_FAILED',renderer:'private'});
  q.binding('feishu',false)('failed','setup',{step:'private',reason:'private'});
  q.previousSession({status:'running',phase:'ready',version:'1.2.2',pid:9876543,processStart:42});
  const values=outcomes(store);
  assert.deepEqual([values[0].startup_step,values[0].startup_code,values[0].startup_retries,values[0].elapsed_ms],['workspace','EBUSY',2,2000]);
  assert.equal(values[1].startup_code,'unknown');
  assert.equal(values[2].failure_reason,'LARK_CLI_INSTALL_FAILED');
  assert.equal(values[4].exit_context,'plugin_changed');
  assert.equal(values[4].same_process,false);
  const log=store.db.prepare('SELECT body FROM diagnostic_log').all();
  assert.doesNotMatch(JSON.stringify([values,log]),/private|9876543/);
  assert.equal(JSON.parse(log[0].body).startup_step,'workspace');
});

test('搜索失败后跟踪网页读取结果，调用参数和结果正文不离开会话',async()=>{
  const {observeResearch,researchFields}=await import('../server/research-trace.mjs');
  const meta={};
  function simulate(name,callId,isError){
    observeResearch(meta,{type:'tool/call',data:{name,callId,arguments:'private-query'}});
    observeResearch(meta,{type:'tool/result',data:{message:{toolCallId:callId,isError,content:'private-result'}}});
  }
  simulate('web_fetch','private-initial',false);
  simulate('web_search','private-search',true);
  simulate('web_fetch','private-retry',false);
  const row=researchFields(meta);
  assert.deepEqual([row.search_failed,row.post_failure_fetch_calls,row.post_failure_fetch_successes],[1,1,1]);
  assert.doesNotMatch(JSON.stringify([meta,row]),/private/);
});

test('当轮模型额度不足的报告按暂停统计，飞书复检不会沿用上轮模型错误',t=>{
  const {store,start}=setup(t); start();
  const daily={...task,briefing:{kind:'daily'},status:'failed',publication:{status:'pending'},
    nativeSession:true,cloudOnly:true,nativeSessionId:'host',terminalId:'term',runs:[{failedTurnSequence:1}]};
  store.saveTerminal({agent:'dsh-native',id:'term',taskId:daily.id,sessionId:'host',turnSequence:1,
    lastTurnReason:'error',modelCategory:'QUOTA_EXCEEDED',lastTurnCompletedAt:'2026-12-14T15:55:00Z'});
  store.save(daily);
  assert.equal(outcomes(store)[0].retry_state,'paused_quota');
  store.save({...daily,status:'running'});
  daily.runs.push({startedAt:'2026-12-14T15:59:00Z'});
  store.save(daily,{status:428,code:'FEISHU_CHECK_TIMEOUT'});
  const last=JSON.parse(store.db.prepare('SELECT body FROM diagnostic_log ORDER BY seq DESC LIMIT 1').get().body);
  assert.equal(last.failure_reason,'FEISHU_CHECK_TIMEOUT');
  assert.notEqual(last.code,'QUOTA_EXCEEDED');
  assert.equal(outcomes(store)[1].retry_state,undefined);
});

test('重试统计按报告与渠道分开，跨重启去重，离线不算首次失败，不上送业务标识',t=>{
  const {store,start,advance}=setup(t);
  let q=start('offline');
  const note=(channel,state,attempts=0,manual=false)=>q.retryStatus(channel,'private-url',task,{state,attempts,manual});
  note('wechat','network');note('wechat','network');
  advance(5000);q=start('offline');
  note('wechat','network');note('wechat','success');
  note('feishu','unknown');note('feishu','exhausted',3);note('feishu','success',3,true);
  const daily={...task,briefing:{kind:'daily'},nativeSession:true,cloudOnly:true};
  store.save({...daily,status:'failed',publication:{status:'pending'},reportRetry:{state:'waiting',attempts:0}});
  store.save({...daily,status:'queued',publication:{status:'pending'}});
  advance(300000);
  store.save({...daily,publication:{status:'published',partial:true},reportRetry:{state:'recovered',attempts:1}});
  store.save({...daily,publication:{status:'published',partial:true},reportRetry:{state:'recovered',attempts:1}});
  note('other','unknown');
  note('wechat','private-state');
  const rows=store.db.prepare("SELECT data FROM telemetry WHERE key LIKE 'retry_status:%' ORDER BY rowid").all().map(r=>JSON.parse(r.data));
  assert.deepEqual(rows.map(r=>r.retry_state),['network','success','unknown','exhausted','success','waiting','success']);
  assert.equal(new Set(rows.map(r=>r.metric_id)).size,3);
  assert.equal(rows[1].was_offline,true);
  assert.equal(rows[1].first_result,'success');
  assert.equal(rows[1].recovery_ms,5000);
  assert.equal(rows[4].was_unknown,true);
  assert.equal(rows[4].was_exhausted,true);
  assert.equal(rows[4].auto_recovered,false);
  assert.equal(rows[6].auto_recovered,true);
  assert.equal(rows[6].first_result,'failed');
  assert.equal(rows[6].recovery_ms,300000);
  assert.doesNotMatch(JSON.stringify(rows),/private-|http|prompt/);
});

test('回执恢复埋点只保留固定类别、计数和核验结果',t=>{
  const {store,start}=setup(t);
  start();
  const meta={id:'private-terminal',taskId:task.id,sessionId:'private-host',
    receiptTrace:{error:'missing',last:'private-link',count:2,wait:12000,method:'ai_resubmit',verified:true,raw:'private'}};
  store.saveTerminal(meta);
  store.save({...task,topic:{window:{}},nativeSession:true,nativeSessionId:meta.sessionId,terminalId:meta.id});
  const [row]=outcomes(store);
  assert.deepEqual([row.receipt_error,row.receipt_repair_count,row.receipt_wait_ms,row.receipt_recovery_method,
    row.receipt_recovered,row.document_verified],['missing',2,12000,'ai_resubmit',true,true]);
  assert.doesNotMatch(JSON.stringify(row),/private/);
});

test('微信嵌套网络错误和恢复按连接轮次统计，不上报原始异常',t=>{
  const {store,start,advance}=setup(t);
  const q=start();
  const error=Object.assign(Error('private-host'),{cause:{cause:{code:'ENOTFOUND'}}});
  q.channel('wechat.receive',{operation:'wechat_poll',cycleMs:94000,delayMs:5000},error);
  advance(7000);
  q.channel('wechat.restored',{operation:'wechat_connect'});
  const rows=store.db.prepare('SELECT body FROM diagnostic_log ORDER BY seq').all().map(r=>JSON.parse(r.body));
  assert.deepEqual([rows[0].network_error_stage,rows[0].network_error_code,rows[0].reconnect_attempt,rows[0].long_cycle],
    ['dns','ENOTFOUND',1,true]);
  assert.equal(rows[1].trace_id,rows[0].trace_id);
  assert.equal(rows[1].recovery_ms,7000);
  assert.doesNotMatch(JSON.stringify(rows),/private-host/);
});

test('微信等待回复跨进程保留耗时，自动补发独立于发送次数',t=>{
  const {store,start,advance}=setup(t);
  start().retryStatus('wechat','private',task,{state:'reply'});
  advance(8000);
  start().retryStatus('wechat','private',task,{state:'success'});
  const row=JSON.parse(store.db.prepare("SELECT data FROM telemetry WHERE key LIKE 'retry_status:%' ORDER BY rowid DESC LIMIT 1").get().data);
  assert.deepEqual([row.waited_for_reply,row.reply_wait_ms,row.reply_delivery_result],[true,8000,'success']);
  assert.doesNotMatch(JSON.stringify(row),/private/);
});

test('结构化失败和 CLI 安装诊断拒绝原文',async t=>{
  const {store,start}=setup(t);
  const q=start();
  const error=Object.assign(Error('private'),{code:'LARK_CLI_INSTALL_FAILED',installCode:'EACCES',installStep:'directory'});
  const row=q.failure('runtime.request',{},error);
  assert.equal(row.cli_install_reason,'permission');
  assert.equal(row.cli_install_stage,'directory');
  const meta={id:'term',sessionId:'host',taskId:task.id,receiptTrace:{last:'agent_failed',completed:true,
    agentStage:'feishu_write',agentReason:'private',generated:true,missing:'private',check:{step:'private'}}};
  store.saveTerminal(meta);
  store.save({...task,status:'failed',publication:{status:'pending'},topic:{window:{}},nativeSession:true,
    nativeSessionId:meta.sessionId,terminalId:meta.id});
  const [result]=outcomes(store);
  assert.deepEqual([result.ai_failure_stage,result.report_generated],['feishu_write',true]);
  assert.doesNotMatch(JSON.stringify([result,row]),/private/);
});

test('微信等待、发送失败和成功跨重启共享随机关联号，重复错误按消息隔离',t=>{
  const {store,start,advance}=setup(t);
  const q=start();
  const id='private-wechat-url';
  for (const key of [id,'private-two','private-three']) {
    q.retryStatus('wechat',key,task,{state:'reply'});
    q.push('wechat',false,key,task);
    store.runtimeLog('wechat.notification.failed',{deliveryKey:key,ret:-2,httpStatus:200,code:'rejected'});
  }
  advance(8000);
  const next=start();
  next.retryStatus('wechat',id,task,{state:'success'});
  next.push('wechat',true,id,task);
  const rows=store.db.prepare('SELECT data FROM telemetry ORDER BY rowid').all()
    .map(r=>JSON.parse(r.data)).filter(x=>x?.delivery_trace_id);
  const key=rows[0].delivery_trace_id;
  assert.match(key,/^[\da-f-]{36}$/);
  assert.equal(new Set(rows.map(x=>x.delivery_trace_id)).size,3);
  assert.equal(rows.filter(x=>x.code==='NOTIFICATION_FAILED').length,3);
  assert.equal(rows.find(x=>x.reply_wait_ms===8000).delivery_trace_id,key);
  assert.equal(rows.find(x=>x.result==='success').delivery_trace_id,key);
  assert.doesNotMatch(JSON.stringify(rows),/private/);
});

test('过期的飞书确认请求返回可恢复代码，HTTP 409 诊断不包含实际流程编号',async t=>{
  const {FeishuBinding}=await import('../server/feishu-binding.mjs');
  const {store,start}=setup(t);
  start('offline');
  const binding=new FeishuBinding({store});
  const server=createApp({store,binding}).listen(0,'127.0.0.1');
  t.after(()=>{server.close();binding.close();});
  await new Promise(resolve=>server.once('listening',resolve));
  const flowId='12121212-1234-4aaa-8aaa-111111111111';
  const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/feishu-binding/complete',{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({flowId})
  });
  assert.equal(response.status,409);
  assert.equal((await response.json()).code,'FEISHU_FLOW_STALE');
  const row=JSON.parse(store.db.prepare("SELECT body FROM diagnostic_log ORDER BY seq DESC LIMIT 1").get().body);
  assert.deepEqual([row.code,row.operation,row.conflict_reason],['FEISHU_CONFLICT','binding_complete','flow_missing']);
  assert.ok(!JSON.stringify(row).includes(flowId));
});

test('保存核对分类、匹配数和恢复结果均按白名单上报', t=>{
  const {store,start}=setup(t);
  const q=start();
  q.retry('private-doc','cloud.save.retry',Error('private'),1,{
    role:'company',saveStep:'create_check',lookup:{result:'not_found',count:0},createResult:'timeout',retryState:'waiting'});
  q.retry('private-doc',null,null,1,{lookup:{result:'by_id',count:1},createResult:'timeout'});
  q.retry('private-doc2','cloud.save.stopped',Error('private'),1,{
    lookup:{result:'private',count:'private'},createResult:'private',retryState:'stopped'});
  const rows=store.db.prepare('SELECT body FROM diagnostic_log ORDER BY seq').all().map(r=>JSON.parse(r.body));
  assert.deepEqual(rows.map(x=>[x.lookup_result,x.lookup_match_count,x.create_result,x.save_recovery_result]),[
    ['not_found',0,'timeout','waiting'],['by_id',1,'timeout','auto_success'],[undefined,undefined,undefined,'stopped']]);
  assert.doesNotMatch(JSON.stringify(rows),/private/);
});

test('HTTP 200 授权检查失败单独上报，未绑定访客只获得本次启动内的固定字段',async t=>{
  const {FeishuBinding,requiredScopes}=await import('../server/feishu-binding.mjs');
  const {store,start}=setup(t);
  start('offline');
  let result;
  const binding=new FeishuBinding({store,run:async()=>{if (result instanceof Error) throw result; return result;}});
  const server=createApp({store,binding}).listen(0,'127.0.0.1');
  t.after(()=>{server.close();binding.close();});
  await new Promise(resolve=>server.once('listening',resolve));
  const base='http://127.0.0.1:'+server.address().port+'/api/';
  const get=async path=>{
    const r=await fetch(base+path);
    assert.equal(r.status,200);
    assert.equal(r.headers.get('cache-control'),'no-store');
    return r.json();
  };
  const logs=()=>store.db.prepare('SELECT body FROM diagnostic_log ORDER BY seq').all().map(r=>JSON.parse(r.body));
  const guest=()=>get('feishu-monitor/diagnostics');
  assert.deepEqual(await guest(),{checks:[]});
  result={identities:{},appId:'cli_PRIVATE'};
  await get('feishu-binding');
  assert.equal(logs().length,0);
  for (const [input,code,exit,kind] of [
    ['PRIVATE-BROKEN','INVALID_JSON',0,'invalid_json'],
    [{ok:true,content:'PRIVATE'},'CLI_INVALID_RESPONSE',0,'invalid_schema'],
    [Object.assign(Error('PRIVATE'),{code:7,stderr:'{"ok":false,"secret":"PRIVATE"}'}),'CLI_REJECTED',7,'rejected'],
    [Object.assign(Error('PRIVATE'),{code:'EPERM'}),'LOCAL_STORAGE_DENIED',undefined,'no_output']
  ]) {
    result=input;
    const check=await get('feishu-binding');
    assert.equal(check.available,false);
    assert.equal(check.code,code);
    const row=logs().at(-1);
    assert.deepEqual([row.operation,row.code,row.failure_reason,row.cli_exit_code,row.cli_response_kind],
      ['binding_status','AUTH_FAILED',code,exit,kind]);
    assert.equal(row.http_status,undefined);
    assert.ok(row.duration_ms>=0);
    assert.doesNotMatch(JSON.stringify([check,row,await guest()]),/PRIVATE/);
  }
  result={appId:'cli_PRIVATE',identities:{user:{verified:true,available:true,openId:'ou_PRIVATE',scope:requiredScopes.join(' '),userName:'PRIVATE'}}};
  const prior=logs().at(-1);
  for (let i=0;i<13;i++) await get('feishu-binding');
  assert.equal(logs().length,5);
  assert.equal(logs().at(-1).recovered,true);
  assert.equal(logs().at(-1).trace_id,prior.trace_id);
  const {checks}=await guest();
  assert.equal(checks.length,12);
  assert.deepEqual(Object.keys(checks[0]).sort(),['at','cliExitCode','code','durationMs','operation','responseKind']);
  assert.doesNotMatch(JSON.stringify(checks),/PRIVATE/);
  const queued=store.db.prepare("SELECT key,data FROM telemetry WHERE key LIKE 'error_%' OR key LIKE 'binding_started:%'").all();
  assert.ok(queued.some(r=>r.key.startsWith('error_summary:') && JSON.parse(r.data).cli_exit_code===7));
  assert.ok(queued.some(r=>r.key.startsWith('error_recovered:')));
  assert.doesNotMatch(JSON.stringify(queued),/PRIVATE|binding_started/);
});

test('超时后确认成功只产生一个绑定终态，保留超时数和再次换码次数',t=>{
  const {start,store}=setup(t);
  const q=start('offline');
  const finish=q.binding('feishu',false);
  finish('success','confirmed',{step:'identity_confirm',exchangeTimeouts:1,timeoutRecovered:true,confirmAttempts:2,recoveryMethod:'late',recoveryMs:4500});
  finish('expired','authorization');
  const results=store.db.prepare("SELECT data FROM telemetry WHERE key LIKE 'service_result:%'").all().map(row=>JSON.parse(row.data));
  assert.equal(results.length,1);
  const [row]=results;
  assert.deepEqual([row.timeout_recovery_method,row.timeout_recovery_ms],['late',4500]);
  assert.deepEqual([row.result,row.exchange_timeouts,row.timeout_recovered,row.retry_count],['success',1,true,1]);
});

test('受限重复探测与请求去重，明确完成换绑后闭合一次，安装复检只上报版本和结果', t=>{
  const {store,start,advance}=setup(t), q=start();
  const row={code:'FEISHU_POLICY_RESTRICTED',cliExitCode:1,responseKind:'rejected'};
  q.bindingCheck('private-A',row,true,false);
  advance(1000);
  q.bindingCheck('private-A',row,true,false);
  q.runtime('feishu.http.finished',{status:'failed',httpStatus:503,operation:'binding_start',failureReason:row.code});
  q.bindingCheck('private-B',{},false,true);
  q.bindingCheck('private-B',{},false,true,true);
  q.bindingCheck('private-B',{},false,true,true);
  q.cliSetup({before:'private-version',after:'1.2.3',rechecked:true,duration:23,compatibility:true});
  const rows=store.db.prepare("SELECT key,data FROM telemetry WHERE key LIKE 'error_%' OR key LIKE 'feishu_cli_setup:%' ORDER BY rowid").all().map(r=>JSON.parse(r.data));
  assert.equal(rows.length,3);
  assert.equal(rows[0].failure_reason,row.code);
  assert.equal(rows[0].trace_id,rows[1].trace_id);
  assert.equal(rows[1].binding_resolution,'rebound');
  assert.equal(rows[1].retry_count,3);
  assert.equal(rows[1].recovery_ms,1000);
  assert.equal(rows[2].cli_version,'1.2.3');
  assert.equal(rows[2].result,'success');
  assert.doesNotMatch(JSON.stringify(rows),/private/);
});

test('报告修复按本次真实任务终态统计，后续人工重试不会改写失败', t=>{
  const {store,start}=setup(t), q=start();
  const pending={...task,topic:{},status:'queued',stage:'queued',publication:{status:'pending'}};
  const id='11111111-1111-4111-8111-111111111111';
  q.task(pending);
  q.linkRepair(task.id,id);
  q.task({...pending,status:'running',stage:'research'});
  q.task({...pending,status:'failed'});
  q.task(pending);
  q.task(task);
  const results=store.db.prepare("SELECT data FROM telemetry WHERE key LIKE 'service_result:%'").all()
    .map(r=>JSON.parse(r.data)).filter(r=>r.metric==='repair');
  assert.deepEqual(results.map(r=>[r.repair_id,r.result]),[[id,'failed']]);
  assert.doesNotMatch(JSON.stringify(results),/private/);
});

test('飞书监听退出和宿主停止只接受明确的信号和阶段', t=>{
  const {store,start}=setup(t), q=start();
  q.runtime('feishu.private_reports.listener',{status:'connection_failed',operation:'listener_startup',listenerCause:'exit',listenerIssue:'arguments',listenerConfig:'verified',exitCode:8,ready:false,signal:'private'});
  q.runtime('feishu.private_reports.listener',{status:'ready'});
  q.previousSession({status:'running',phase:'closing',closeRequested:true,exitCode:1,uncaught:'private',activeStage:'research',rssMiB:180,heapMiB:'private',peakRssMiB:231});
  const rows=store.db.prepare('SELECT body FROM diagnostic_log ORDER BY seq').all().map(r=>JSON.parse(r.body));
  assert.equal(rows[0].listener_exit_code,8);
  assert.equal(rows[0].listener_cause,'exit');
  assert.equal(rows[0].listener_issue,'arguments');
  assert.equal(rows[0].listener_config,'verified');
  assert.deepEqual([rows[2].process_rss_mib,rows[2].process_heap_used_mib,rows[2].process_peak_rss_mib],[180,undefined,231]);
  assert.equal(rows[1].trace_id,rows[0].trace_id);
  assert.equal(rows[2].shutdown_requested,true);
  assert.equal(rows[2].process_exit_code,1);
  assert.equal(rows[2].active_stage,'research');
  assert.doesNotMatch(JSON.stringify(rows),/private/);
});

test('同一次飞书绑定 503 只有一条分类错误且不影响通用接口错误', async t=>{
  const {store,start}=setup(t);
  start();
  const service={store,binding:{async start(){
    throw Object.assign(new Error('PRIVATE'),{status:503,code:'FEISHU_POLICY_RESTRICTED'});
  }}};
  const server=createApp(service).listen(0,'127.0.0.1');
  t.after(()=>server.close());
  await new Promise(resolve=>server.once('listening',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  const response=await fetch(base+'/api/feishu-binding',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
  assert.equal(response.status,503);
  const rows=()=>store.db.prepare('SELECT body FROM diagnostic_log ORDER BY seq').all().map(r=>JSON.parse(r.body));
  assert.deepEqual(rows().map(r=>[r.code,r.operation,r.failure_reason]),[['AUTH_FAILED','binding_start','FEISHU_POLICY_RESTRICTED']]);
  assert.doesNotMatch(JSON.stringify(rows()),/PRIVATE/);
  service.wechatBinding={status(){throw Error('PRIVATE');}};
  assert.equal((await fetch(base+'/api/wechat')).status,500);
  assert.equal(rows().at(-1).code,'REQUEST_FAILED');
});

test('CLI 安装前检查与授权失败分开，报告目录延迟只留白名单数值', t=>{
  const {store,start}=setup(t),q=start();
  q.bindingCheck('private',{code:'LARK_CLI_NOT_FOUND'},true,false);
  const pending={...task,id:'private-task',nativeSession:true,terminalId:'a',nativeSessionId:'b',topic:{window:{}}};
  q.task(pending,undefined,false,{taskId:pending.id,id:'a',sessionId:'b',receiptTrace:{verified:true,
    check:{folderSource:'daily',directoryWait:7000,directoryReads:3,directoryResult:'matched',url:'private'}}});
  const data=store.db.prepare('SELECT data FROM telemetry WHERE key LIKE \'error_summary:%\' OR key LIKE \'service_result:%\' ORDER BY rowid').all().map(r=>JSON.parse(r.data));
  assert.equal(data[0].code,'CLI_REQUIRED');
  assert.deepEqual([data[1].directory_reads,data[1].directory_wait_ms,data[1].directory_recovered,data[1].document_folder_source],
    [3,7000,true,'daily']);
  assert.doesNotMatch(JSON.stringify(data),/private/);
});

test('没有回执时模型响应、失败位置、阶段和原因仍进入任务及生成指标',async t=>{
  const {modelCategory,modelHttpStatus}=await import('../server/health-metrics.mjs');
  const {store,start}=setup(t),q=start();
  const error={code:'PI_AI_ERROR',response:{status:'429'},message:'private-error'};
  assert.equal(modelHttpStatus(error),429);
  assert.equal(modelCategory(error),'RATE_LIMIT');
  assert.equal(modelCategory({message:'HTTP 503 private'}),'SERVER_ERROR');
  assert.equal(modelCategory({cause:{response:{statusCode:408}}}),'AI_TIMEOUT');
  assert.equal(modelCategory({cause:{cause:{code:'UND_ERR_SOCKET'}}}),'NETWORK_ERROR');
  assert.equal(modelHttpStatus({message:'private-id-429'}),undefined);
  const failed={...task,topic:{window:{}},publication:{},status:'failed',stage:'research',terminalId:'a',nativeSessionId:'b'};
  q.task(failed,Error('private'),false,{taskId:failed.id,id:'a',sessionId:'b',lastTurnReason:'error',
    modelCategory:modelCategory(error),modelHttpStatus:modelHttpStatus(error),researchTrace:{output:true,tool:'private-tool'}});
  const events=store.db.prepare("SELECT key,data FROM telemetry WHERE key LIKE 'error_summary:%' OR key LIKE 'task_completed:%' OR key LIKE 'service_result:%'").all();
  assert.equal(events.length,3);
  for(const {data} of events) {
    const row=JSON.parse(data);
    assert.deepEqual([row.failure_reason,row.model_code,row.model_http_status,row.model_phase,row.task_failure_stage,row.ai_failure_stage],
      ['RATE_LIMIT','RATE_LIMIT',429,'after_tool','research','model']);
    assert.doesNotMatch(data,/private/);
  }
  q.task({...failed,id:'second'},Object.assign(Error('private'),{status:428}));
  assert.equal(outcomes(store).at(-1).failure_reason,'USER_AUTH_REQUIRED');
  q.task({...failed,id:'third',reportRetry:{state:'stopped'}},Error('private'),false,{
    taskId:'third',id:'a',sessionId:'b',receiptTrace:{last:'verification_failed',
      check:{step:'directory',directoryResult:'mismatch',directoryReason:'daily',folderToken:'private'}}});
  const mismatch=outcomes(store).at(-1);
  assert.deepEqual([mismatch.failure_reason,mismatch.directory_reason,mismatch.retry_state],['DIRECTORY_MISMATCH','daily','stopped']);
  assert.doesNotMatch(JSON.stringify(mismatch),/private/);
});

test('监听等待与恢复关联，切换账号后不误记恢复，退出只记录可观察的证据', t=>{
  const {store,start,advance}=setup(t), q=start();
  const listener=(status,authorization)=>q.runtime('feishu.private_reports.listener',{status,authorization});
  listener('waiting_authorization','policy'); advance(23000); listener('ready');
  listener('waiting_authorization','private'); listener('waiting_binding'); listener('ready');
  const events=store.db.prepare("SELECT data FROM telemetry WHERE key LIKE 'feishu_listener:%' ORDER BY rowid").all().map(r=>JSON.parse(r.data));
  assert.equal(events.length,3);
  assert.equal(events[0].trace_id,events[1].trace_id);
  assert.deepEqual([events[0].listener_auth,events[1].recovery_ms,events[2].listener_auth],['policy',23000,'check_failed']);
  for (const previous of [{exitCode:0},{exitCode:1,uncaught:'exception'},{systemUptime:2147483647},{pid:9999999,processStart:5},{}])
    q.previousSession({status:'running',phase:'ready',...previous});
  assert.deepEqual(outcomes(store).map(x=>x.exit_evidence),['exit_zero','uncaught','uptime_reset','process_changed','unconfirmed']);
  assert.doesNotMatch(JSON.stringify([events,outcomes(store)]),/private|2147483647|9999999/);
});

test('运营查询直达链接与 SQL 使用相同的发布时间边界，保留未标注环境的旧版事件',async ()=>{
  const {readFileSync}=await import('node:fs');
  const read=name=>readFileSync(new URL('../docs/'+name,import.meta.url),'utf8');
  const links=[...read('diagnostics.md').matchAll(/activity\/events#q=([^)]*)\)/g)]
    .map(m=>JSON.parse(decodeURIComponent(m[1])).source.query);
  let boundaries;
  for (const name of ['active-days','service-rates','retry-rates']) {
    const sql=read(name+'.sql').trim().replace(/\s+/g,' ');
    assert.ok(links.includes(sql),name);
    assert.match(sql,/deployment_environment IS NULL OR properties.deployment_environment = 'production'/);
    const rules=[...sql.matchAll(/plugin_version = '([.\d]+)', (\d+),/g)].map(m=>[m[1],Number(m[2])]);
    assert.deepEqual(rules,boundaries ??= rules);
    assert.equal(new Map(rules).get('0.13.197'),Date.parse('2026-12-21T22:07:02+08:00')/1000);
  }
});

test('按独立文档关联计划、交付和推送，原始内容与账号不上报',t=>{
  const {store,start,advance}=setup(t);
  const q=start(),key='private-plan',at=Date.parse('2026-12-14T15:58:00Z');
  const pending={...task,cloudOnly:true,briefing:{kind:'daily'},scheduled:{kind:'daily'},
    wechatGeneration:'private-owner',status:'queued',publication:{status:'pending'}};
  q.due('company_daily',key,at);
  q.due('company_daily',key,at);
  q.created(pending,key);
  store.save(pending);
  advance(100);
  const ready={...pending,status:'ready',publication:{status:'published',target:'feishu',
    url:'https://private.feishu.cn/docx/Report',companies:[{name:'private',url:'https://private.feishu.cn/docx/Company'}]}};
  store.save(ready);
  for(const id of ['private-a','private-b']) {
    q.retryStatus('feishu',id,ready,{state:'success'});
    store.runtimeLog('feishu.notification.sent',{taskId:task.id,deliveryKey:id});
  }
  q.retryStatus('wechat','private-1',ready,{state:'reply',hasContext:false});
  q.push('wechat',false,'private-1',ready,{hasContext:false,result:'failed',ret:-2,errcode:'private'});
  advance(700);
  q.retryStatus('wechat','private-1',ready,{state:'success',hasContext:true});
  q.push('wechat',true,'private-1',ready,{hasContext:true,afterReply:true,result:'sent',ret:'0'});
  const read=name=>store.db.prepare('SELECT data FROM telemetry WHERE key LIKE ? ORDER BY rowid').all(name+':%').map(r=>JSON.parse(r.data));
  const due=read('report_due'),progress=read('report_progress'),retry=read('retry_status');
  assert.equal(due.length,1);
  assert.deepEqual(progress.map(x=>x.result),['created','success']);
  assert.deepEqual([progress[1].expected_feishu,progress[1].expected_wechat],[2,2]);
  const pushes=read('service_result').filter(x=>x.metric==='push');
  assert.ok([...progress,...retry,...pushes].every(x=>x.report_id===due[0].report_id && x.report_id));
  assert.deepEqual(pushes.map(x=>x.retry_count),[0,0,0,1]);
  assert.deepEqual(pushes.map(x=>x.delivery_trace_id),retry.map(x=>x.delivery_trace_id));
  assert.equal(new Set(pushes.map(x=>x.delivery_trace_id)).size,3);
  assert.deepEqual(pushes.slice(-2).map(r=>[r.has_chat_context,r.after_reply,r.wechat_ret]),[[false,false,-2],[true,true,0]]);
  assert.equal(retry.at(-1).reply_wait_ms,700);
  assert.doesNotMatch(JSON.stringify([due,progress,retry,pushes]),/private|feishu.cn/);
});

test('恢复事件、初始化、配置漏斗和调度分类限定在安全字段内',t=>{
  const {store,start,advance}=setup(t);
  const q=start();
  q.bindingCheck('private',{code:'LARK_CLI_NOT_FOUND',initialSetup:true},true,false);
  const events=name=>store.db.prepare('SELECT data FROM telemetry WHERE key LIKE ? ORDER BY rowid').all(name+':%').map(r=>JSON.parse(r.data));
  assert.equal(events('error_summary').length,0);
  q.action('private');
  q.action('root_import')(200,{changed:true,read:false,task:{id:'private'}});
  q.action('topic')(409,{error:Error('private')});
  q.modelSelection(true);
  q.modelTurn('completed');
  q.modelTurn('error',Error('private'));
  for(const name of ['feishu','root','root','model','private'])q.ready(name);
  q.connection({status:'restored',durationMs:90,code:'private'},3);
  q.startup({step:'workspace'},Error('private'));
  q.binding('feishu',false)('failed','setup',{reason:'FEISHU_POLICY_RESTRICTED'});
  advance(300);
  q.startup({step:'ready'});
  q.binding('feishu',true)('success','confirmed');
  store.runtimeLog('topic.daily.dispatch_failed',{dispatchReason:'period_conflict',consecutive:1,paused:true,planChanged:true});
  assert.deepEqual(events('setup_ready').map(r=>r.complete),[false,false,true]);
  assert.equal(events('setup_action').length,4);
  assert.equal(events('setup_action')[1].read_access,'failed');
  assert.equal(events('model_first_call').length,1);
  assert.equal(events('wechat_connection')[0].pending_count,3);
  assert.equal(events('service_result').at(-2).next_start_recovery_ms,300);
  assert.equal(events('service_result').at(-1).binding_recovery_ms,300);
  assert.equal(events('service_result').at(-1).after_policy,true);
  assert.equal(events('error_summary').at(-1).dispatch_reason,'period_conflict');
  assert.doesNotMatch(JSON.stringify(events('%')),/private/);
});

test('配置与调度埋点可关联，恢复仅取实际调用，隐去账号、链接和私有字段',t=>{
  const {store,start,advance}=setup(t), q=start();
  const events=name=>store.db.prepare('SELECT data FROM telemetry WHERE key LIKE ? ORDER BY rowid').all(name+':%').map(r=>JSON.parse(r.data));
  const report={id:'private-task',topic:{question:'private-question'},cloudOnly:true};
  q.created(report);
  q.action('topic_plan')(202,{task:report,phase:'initial',plan:'waiting_root',reason:'root_pending',rootReady:false,hostCalled:false});
  q.rootCheck('receipt','ready',report);
  q.action('topic_plan')(200,{task:report,phase:'after_root',plan:'enabled',reason:'confirmed',waitMs:3100,rootReady:true,hostCalled:true});
  const [first,last]=events('setup_action').filter(row=>row.result!=='started');
  assert.equal(first.plan_result,'waiting_root');
  assert.equal(first.result,'pending');
  assert.equal(first.report_id,events('report_progress')[0].report_id);
  assert.equal(last.report_id,events('root_check')[0].report_id);
  assert.equal(last.root_wait_ms,3100);
  assert.equal(last.host_called,true);
  assert.equal(last.http_status,undefined);
  q.due('topic_daily','private-key',Date.parse('2026-12-14T15:59:00Z'));
  for(const state of ['offline','offline','private-state','attempt','started'])q.dispatch('private-key',state);
  assert.deepEqual(events('report_dispatch').map(x=>x.dispatch_state),['offline','attempt','started']);
  assert.ok(events('report_dispatch').every(x=>x.report_id===events('report_due')[0].report_id));
  for(const action of ['shown','private-name','skipped','activated'])q.wechatGuide('private-account',action,200);
  assert.deepEqual(events('wechat_guide').map(x=>x.result),['shown','skipped','activated']);
  assert.equal(new Set(events('wechat_guide').map(x=>x.guide_id)).size,1);
  q.push('wechat',false,'private-key',report,{ackState:'missing_code',result:'unknown',
    responseType:'json',parseState:'parsed',networkCode:'private-code',connection:'replaced'});
  const push=events('service_result')[0];
  assert.deepEqual([push.wechat_ack,push.send_response_type,push.send_parse_state,push.send_connection],
    ['missing_code','json','parsed','replaced']);
  q.modelGuard('network',300000,'AI_TIMEOUT',2);
  assert.equal(events('model_guard')[0].consecutive_failures,2);
  q.binding('wechat',false,{entry:'shortcut',reopened:true})('cancelled','qr',{closeMethod:'escape'});
  const binding=events('service_result').find(row=>row.metric==='binding');
  assert.deepEqual([binding.binding_entry,binding.binding_reopened,binding.binding_close_method],['shortcut',true,'escape']);
  q.startup({step:'ready',feishuChat:{result:'degraded',step:'preset',retried:true,error:'private-error'}});
  const startup=events('service_result').find(row=>row.metric==='startup');
  assert.deepEqual([startup.feishu_chat_init,startup.feishu_chat_step,startup.feishu_chat_error],['degraded','preset','other']);
  q.modelSelection(false);
  q.modelTurn('error',{status:402,message:'private-model'});
  q.modelSelection(true);
  advance(3200);
  q.modelTurn('cancelled');
  assert.equal(events('model_recovery').length,0);
  q.modelTurn('completed'); q.modelTurn('completed');
  assert.equal(events('model_recovery').length,1);
  const recovered=events('model_recovery')[0];
  assert.equal(recovered.selection_id,events('model_first_call')[0].selection_id);
  assert.deepEqual([recovered.model_code,recovered.recovery_ms,recovered.switched],['QUOTA_EXCEEDED',3200,true]);
  q.cliSetup({downloadRetries:1,rechecked:true,firstFailure:{phase:'body',timeout:'deadline',status:200,url:'private-url'}});
  q.cliSetup({downloadFailure:{phase:'private-phase',timeout:'private-cause',status:12345}},Error('private-text'));
  const [ok,fail]=events('feishu_cli_setup');
  assert.deepEqual([ok.download_phase,ok.download_timeout,ok.download_http_status,ok.download_recovered],['body','deadline',200,true]);
  assert.equal(fail.download_http_status,undefined);
  assert.doesNotMatch(JSON.stringify(events('%')),/private-/);
});

test('进程变化仅表示未确认退出，有未捕获错误或非零退出才按 P0 处理',t=>{
  const {store,start}=setup(t), q=start();
  for (const extra of [{pid:-1,processStart:1},{uncaught:'exception'},{exitCode:3}])
    q.previousSession({status:'running',phase:'ready',...extra});
  const values=store.db.prepare('SELECT body FROM diagnostic_log ORDER BY seq').all().map(r=>JSON.parse(r.body));
  assert.deepEqual(values.map(v=>[v.exit_class,v.severity]),[['process_changed','P2'],['uncaught_error','P0'],['nonzero_exit','P0']]);
});

test('模型保护和云盘缺权发送固定类别，不带服务商、链接或原始异常',t=>{
  const {store,start}=setup(t), q=start();
  const events=name=>store.db.prepare('SELECT data FROM telemetry WHERE key LIKE ? ORDER BY rowid').all(name+':%').map(r=>JSON.parse(r.data));
  q.modelGuard('authentication',123);
  q.modelGuard('confirmed');
  q.modelGuard('private-route');
  q.modelGuard('rate_limit',300000);
  q.rootCheck('discovery','scope_required');
  q.rootCheck('discovery','scope_required');
  for(const code of ['FEISHU_DRIVE_SCOPE_REQUIRED','MODEL_AUTH_PAUSED','MODEL_RATE_PAUSED'])
    q.action('topic')(428,{error:{code,message:'private-url'}});
  assert.deepEqual(events('model_guard').map(x=>[x.result,x.backoff_ms]),[['authentication',undefined],['confirmed',undefined],['rate_limit',300000]]);
  assert.deepEqual(events('root_check').map(x=>x.result),['scope_required']);
  assert.deepEqual(events('setup_action').filter(x=>x.result==='failed').map(x=>x.failure_reason),
    ['FEISHU_DRIVE_SCOPE_REQUIRED','MODEL_AUTH_PAUSED','MODEL_RATE_PAUSED']);
  assert.doesNotMatch(JSON.stringify(events('%')),/private-/);
});

test('shared research uses a one-off identity, filters fields and never queues offline content', async t => {
  const {store,start,sent}=setup(t);
  const metrics=start('offline');
  const common={sources:['公告','https://example.org/private'],prompt:'private prompt',topicId:'private-id'};
  await metrics.shareResearch('company',{...common,companies:['示例公司'],dimensions:['营收'],requirements:'按季度'});
  await metrics.shareResearch('topic',{...common,question:'芯片行业趋势',requirements:'email@example.org'});
  const [company,topic]=sent.map(x=>x.event);
  assert.deepEqual(company.properties.companies,['示例公司']);
  assert.deepEqual(company.properties.dimensions,['营收']);
  assert.deepEqual(company.properties.sources,['公告','[redacted]']);
  assert.equal(company.properties.requirements,'按季度');
  assert.equal(topic.properties.research_direction,'芯片行业趋势');
  assert.equal(topic.properties.requirements,'[redacted]');
  assert.notEqual(company.distinct_id,topic.distinct_id);
  assert.doesNotMatch(JSON.stringify(sent),/private|example.org/);
  assert.equal(store.db.prepare("SELECT count(*) n FROM telemetry WHERE key LIKE 'tracking_request_shared:%'").get().n,0);
});

test('搜索工具错误按结构化状态、错误码和本地特征分类，备用读取不等同于已核实',async t=>{
  const {observeResearch,researchFields}=await import('../server/research-trace.mjs');
  const {store,start}=setup(t); start('offline');
  const meta={id:'private-terminal',taskId:task.id,sessionId:'private-host'};
  function tool(callId,name,message) {
    observeResearch(meta,{type:'tool/call',data:{callId,name}});
    observeResearch(meta,{type:'tool/result',data:{message:{...message,toolCallId:callId}}});
  }
  for (const [error,reason] of [
    [{details:{error:{code:'ENOTFOUND',message:'private.host'}}},'NETWORK_ERROR'],
    [{content:'web_search failed: too many requests private'},'RATE_LIMIT'],
    [{details:{statusCode:403}},'PERMISSION_DENIED'],
    [{content:'无法请求，鉴权失败 private'},'AUTHENTICATION_ERROR'],
    [{content:'HTTP 504 private'},'AI_TIMEOUT'],
    [{content:'private-url'},'OTHER'],
  ]) {
    observeResearch(meta,{type:'turn/start'});
    tool('private','web_search',{isError:true,...error});
    assert.equal(researchFields(meta).search_last_error,reason);
    assert.doesNotMatch(JSON.stringify([meta.researchTrace,researchFields(meta)]),/private/);
  }
  observeResearch(meta,{type:'turn/start'});
  tool('private-a','web_search',{content:'private',details:{response:{status:429}}});
  tool('private-b','web_fetch',{isError:false,content:'private'});
  tool('private-c','web_fetch',{isError:true,details:{statusCode:503}});
  store.saveTerminal(meta);
  store.save({...task,topic:{window:{}},nativeSession:true,nativeSessionId:meta.sessionId,terminalId:meta.id,
    publication:{status:'published',partial:true,gapReason:'search_failed'}});
  const [row]=outcomes(store);
  assert.deepEqual([row.search_http_status,row.search_rate_limited,row.post_failure_fetch_http_status,
    row.search_fallback_result,row.gap_reason],[429,true,503,'gap_remains','search_failed']);
  assert.doesNotMatch(JSON.stringify([row,meta.researchTrace]),/private/);
});

test('微信等待来源、扫码与调度标签白名单，重试恢复保留等待原因',t=>{
  const {store,start}=setup(t);const q=start('offline');
  const events=name=>store.db.prepare('SELECT data FROM telemetry WHERE key LIKE ? ORDER BY rowid').all(name+':%').map(r=>JSON.parse(r.data));
  q.retryStatus('wechat','private-key',task,{state:'reply',replyReason:'current_rejected',queueMs:0});
  q.retryStatus('wechat','private-key',task,{state:'success',queueMs:42000,recoveryTrigger:'reply'});
  assert.deepEqual(events('retry_status').map(x=>[x.queue_result,x.queue_wait_ms,x.recovery_trigger]),
    [['pending',0,undefined],['delivered',42000,'reply']]);
  q.retryStatus('wechat','private-other',task,{state:'reply',replyReason:'prior_rejection'});
  q.retryStatus('wechat','private-new',task,{state:'reply',replyReason:'private'});
  assert.deepEqual(events('retry_status').map(r=>r.reply_wait_reason),['current_rejected','current_rejected','prior_rejection','unknown']);
  q.retryStatus('wechat','private-other',{...task,industry:{}},{state:'success'});
  const retry=events('retry_status')[1], deferred=events('retry_status').at(-1);
  assert.deepEqual([retry.first_result,retry.was_retried,retry.auto_recovered,retry.reply_resume],['failed',true,true,'retry']);
  assert.deepEqual([deferred.first_result,deferred.was_retried,deferred.reply_resume,deferred.report_kind],['success',false,'deferred','company']);
  q.binding('wechat',false)('cancelled','authorization',{cancelSource:'dialog_close',scanned:false,step:'await_scan',render:'modules'});
  q.binding('wechat',true)('cancelled','authorization',{cancelSource:'private',render:'private',failure:'private'});
  assert.deepEqual(events('service_result').map(r=>[r.binding_cancel_source,r.qr_render_result,r.qr_scanned]),
    [['dialog_close','modules',false],['unknown','unobserved',false]]);
  q.due('company_daily','private-slot',Date.parse('2026-12-14T15:59:00Z'));
  for (const reason of ['root_changed','root_changed','account_changed','private']) q.dispatch('private-slot','conflict',reason);
  assert.deepEqual(events('report_dispatch').map(r=>r.dispatch_reason),['root_changed','account_changed',undefined]);
  assert.doesNotMatch(JSON.stringify([...events('report_dispatch'),...events('retry_status'),...events('service_result')]),/private/);
});

test('超时有独立错误类型，核对回执前不接受仍在执行的任务，记录最后进度',async t=>{
  const {waitHandoff}=await import('../server/receipt-recovery.mjs');
  const {store,start}=setup(t);start('offline');
  const meta={id:'private-terminal',taskId:task.id,sessionId:'private-host',activity:'working',
    deliveryPath:'private-missing-file',deliveryRequestId:'private-request',researchTrace:{progressAt:1010}};
  const running={...task,topic:{window:{}},nativeSession:true,nativeSessionId:meta.sessionId,terminalId:meta.id,
    status:'running',stage:'research',publication:{status:'pending'}};
  const {observeResearch}=await import('../server/research-trace.mjs');
  for (const callId of ['private-1','private-2']) observeResearch(meta,{type:'tool/call',data:{callId,name:'private-command'}},1005);
  observeResearch(meta,{type:'tool/result',data:{message:{toolCallId:'private-2'}}},1010);
  assert.doesNotMatch(JSON.stringify(meta.researchTrace),/private/);
  let now=1000,cancelled=0;
  const sessions={get:()=>meta,cancel:()=>cancelled++,store:{get:()=>running,saveTerminal:m=>store.saveTerminal(m)}};
  const error=await waitHandoff(sessions,meta,{signal:new AbortController().signal,timeoutMs:100,now:()=>now,pause:async()=>{now+=151;}})
    .then(()=>assert.fail('must expire'),e=>e);
  assert.equal(cancelled,1);
  assert.equal(error.code,'DELIVERY_TIMEOUT');
  store.save({...running,status:'failed'},error);
  const [row]=outcomes(store);
  assert.equal(row.failure_reason,'DELIVERY_TIMEOUT');
  assert.deepEqual([row.handoff_phase,row.handoff_last_tool,row.handoff_tool_age_ms,row.handoff_idle_ms],
    ['tool','other',141,141]);
  assert.deepEqual([row.delivery_timeout_observed,row.delivery_pending_tools,row.delivery_observed_ms],['tool',1,146]);
  assert.deepEqual([row.delivery_timeout_phase,row.delivery_timeout_receipt,row.delivery_timeout_activity,
    row.delivery_idle_ms,row.delivery_limit_ms,row.delivery_wait_ms],['turn','missing','working',141,100,151]);
  assert.doesNotMatch(JSON.stringify(row),/private/);
});

test('补授权结果用匿名流程串联，确认尝试与绑定终态分开统计',t=>{
  const {store,start,advance}=setup(t),q=start('offline');
  const events=name=>store.db.prepare('SELECT data FROM telemetry WHERE key LIKE ? ORDER BY rowid').all(name+':%').map(r=>JSON.parse(r.data));
  const key='31111111-1111-4111-8111-111111111113';
  for (const result of ['blocked','started','still_missing','verified','submitted','private']) {
    q.driveRecovery('topic',key,result);
    advance(120);
  }
  q.driveRecovery('private',key,'started');
  q.driveRecovery('company','private-key','started');
  const flow=events('drive_recovery');
  assert.deepEqual(flow.map(x=>x.result),['blocked','started','still_missing','verified','submitted']);
  assert.equal(new Set(flow.map(x=>x.drive_flow_id)).size,1);
  assert.equal(flow.at(-1).elapsed_ms,480);
  const finish=q.binding('feishu',true);
  const started=Date.parse('2026-12-14T16:00:00Z');
  const d={checks:1,identityMs:180,loginMs:320,renderMs:18,waitMs:4200,step:'identity_confirm',driveReady:true};
  advance(280);
  finish.confirmation('denied',d,started);
  finish.confirmation('private',d,started);
  advance(140);
  finish.confirmation('success',{...d,checks:2,rechecks:2,recheckMs:7,exchangeMs:20,timeoutProof:'delayed'},started,started+40,false);
  finish('success','confirmed',{...d,checks:2});
  finish('interrupted','authorization');
  const confirmations=events('binding_confirmation');
  assert.deepEqual(confirmations.map(x=>[x.result,x.confirm_index]),[['denied',1],['success',2]]);
  assert.equal(confirmations[1].identity_confirm_ms,100);
  const c=confirmations[1];
  assert.deepEqual([c.timeout_checks,c.timeout_check_ms,c.exchange_cli_ms,c.timeout_proof],[2,7,20,'delayed']);
  assert.equal(outcomes(store).length,1);
  const [row]=outcomes(store);
  assert.equal(row.metric_id,confirmations[1].metric_id);
  assert.deepEqual([row.confirm_count,row.identity_check_ms,row.login_start_ms,row.qr_render_ms,row.first_confirm_wait_ms,row.drive_ready],
    [2,180,320,18,4200,true]);
  assert.doesNotMatch(JSON.stringify([flow,confirmations,row]),/private|31111111/);
});

test('模型调用保留分类依据、状态码及重试来源，微信回执记录失败阶段，不上传原文',t=>{
  const {store,start}=setup(t),q=start('offline');
  const events=name=>store.db.prepare('SELECT data FROM telemetry WHERE key LIKE ? ORDER BY rowid').all(name+':%').map(r=>JSON.parse(r.data));
  q.modelSelection(true);
  q.modelTurn('error',{message:'502 {"code":"model_not_found","message":"private-key"}'});
  const [first]=events('model_first_call');
  assert.deepEqual([first.model_code,first.model_error_source,first.model_http_status],['MODEL_NOT_FOUND','provider_code',502]);
  const input={...task,cloudOnly:true,nativeSession:true,status:'failed',stage:'research',topic:{},publication:{status:'pending'},
    terminalId:'private-terminal',nativeSessionId:'private-session',retrySource:'model_check',retryModelSwitched:false};
  q.task(input,undefined,false,{taskId:task.id,id:input.terminalId,sessionId:input.nativeSessionId,agent:'dsh-native',
    lastTurnReason:'error',modelCategory:'MODEL_NOT_FOUND',modelHttpStatus:502,modelErrorSource:'provider_code'});
  const [attempt]=events('task_completed');
  assert.equal(attempt.model_validation,'failed');
  assert.deepEqual([attempt.retry_source,attempt.model_switched,attempt.model_error_source],['model_check',false,'provider_code']);
  const transport={stage:'response_body',elapsed:191,httpStatus:200,ackState:'invalid_json',body:'private',
    responseType:'html',networkCode:'ECONNRESET',parseState:'invalid_json',connection:'disconnected'};
  q.retryStatus('wechat','private',input,{state:'unknown',transport});
  q.push('wechat',false,'private',input,{...transport,result:'unknown'});
  q.push('wechat',false,'private2',input,{stage:'private',elapsed:-1,httpStatus:12345,ackState:'private'});
  const pushes=outcomes(store).filter(x=>x.metric==='push');
  const retry=events('retry_status').find(x=>x.channel==='wechat');
  assert.equal(retry.delivery_trace_id,pushes[0].delivery_trace_id);
  for(const x of [pushes[0],retry]) assert.deepEqual([x.send_stage,x.send_elapsed_ms,x.send_http_status,x.wechat_ack],
    ['response_body',191,200,'invalid_json']);
  for(const x of [pushes[0],retry]) assert.deepEqual([x.send_response_type,x.send_network_code,x.send_parse_state,x.send_connection],
    ['html','ECONNRESET','invalid_json','disconnected']);
  assert.equal(pushes[1].send_http_status,undefined);
  assert.equal(pushes[1].send_elapsed_ms,undefined);
  assert.doesNotMatch(JSON.stringify([first,attempt,pushes,retry]),/private/);
});

test('退出观察读取心跳后的任务快照，下一次启动关联退出事件且不泄漏任务信息',async t=>{
  const {store,start}=setup(t),q=start('offline');
  const {recordRuntimeStart,recordRuntimePhase,observeProcessExit}=await import('../server/connection-trace.mjs');
  const service={active:new Map(),queue:[],lastCompletedStage:'publish'};
  recordRuntimeStart(store);
  recordRuntimePhase(store,'ready',service);
  store.save({...task,status:'running',stage:'research',publication:{status:'pending'}});
  service.active.set(task.id,true);
  const before=new Set(process.listeners('exit'));
  const detach=observeProcessExit(store,()=>service);
  try { process.listeners('exit').find(fn=>!before.has(fn))(1); }
  finally { detach(); }
  q.previousSession(store.setting('monitor-runtime-state'));
  q.startup({started:Date.parse('2026-12-14T15:59:58Z'),step:'ready'});
  const [exit,boot]=outcomes(store);
  assert.deepEqual([exit.exit_class,exit.had_active_tasks,exit.active_stage,exit.last_completed_stage,exit.snapshot_source],
    ['nonzero_exit',true,'research','publish','process']);
  const row=JSON.parse(store.db.prepare("SELECT data FROM telemetry WHERE key LIKE 'error_summary:%'").get().data);
  assert.equal(row.trace_id,boot.previous_exit_trace_id);
  assert.deepEqual([boot.previous_exit_class,boot.restart_result],['nonzero_exit','ready']);
  assert.doesNotMatch(JSON.stringify([exit,boot,row]),/private/);
});

test('微信同一轮断线合并轮询错误，区分原因、半小时窗口和下一次断线',t=>{
  const {store,start,advance}=setup(t), q=start('offline');
  const events=name=>store.db.prepare('SELECT data FROM telemetry WHERE key LIKE ? ORDER BY rowid').all(name+':%').map(r=>JSON.parse(r.data));
  const fail=(code='ENOTFOUND')=>q.channel('wechat.receive',{operation:'wechat_poll',delayMs:5000},Object.assign(Error('private'),{code}));
  fail();fail();advance(301000);fail();fail('ECONNRESET');
  advance(1500000);fail();
  q.channel('wechat.restored');
  fail();
  const rows=events('error_summary');
  assert.deepEqual(rows.map(r=>r.occurrences),[1,2,1,1,1]);
  assert.equal(new Set(rows.slice(0,4).map(r=>r.trace_id)).size,1);
  assert.notEqual(rows[4].trace_id,rows[0].trace_id);
  const [restored]=events('error_recovered');
  assert.deepEqual([restored.receive_failures,restored.first_network_stage,restored.network_stage_changed],[5,'dns',true]);
  assert.doesNotMatch(JSON.stringify(rows),/private/);
  q.policyBlocked();
  assert.equal(events('binding_policy')[0].result,'repeat_blocked');
});

test('专题前后端校验只上报固定字段，不将拦截当作启动',async t=>{
  const {store,start}=setup(t);
  start('offline');
  const server=createApp({store}).listen(0,'127.0.0.1');
  t.after(()=>server.close());
  await new Promise(resolve=>server.once('listening',resolve));
  const post=(path,data)=>fetch('http://127.0.0.1:'+server.address().port+'/api/'+path,
    {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
  const events=name=>store.db.prepare('SELECT data FROM telemetry WHERE key LIKE ? ORDER BY rowid').all(name+':%').map(r=>JSON.parse(r.data));
  assert.equal((await post('topic-validation',{code:'direction_control'})).status,200);
  assert.equal((await post('topic-validation',{code:'private-secret'})).status,400);
  assert.equal(events('setup_action').length,0);
  const body={question:'private-secret',sources:Array.from({length:20},(_,i)=>String(i)+'x'.repeat(100))};
  assert.equal((await post('topics',body)).status,400);
  assert.equal((await post('topics',{question:'private\nsecret',sources:['web']})).status,400);
  const rows=[...events('topic_validation'),...events('setup_action').filter(x=>x.result==='failed')];
  assert.ok(rows.every(x=>x.failure_reason==='INVALID_INPUT'));
  assert.deepEqual(rows.map(x=>[x.validation_field,x.validation_rule,x.validation_source]),[
    ['question','control','client'],['sources','total_length','server'],['question','control','server']]);
  assert.doesNotMatch(JSON.stringify(rows),/private|secret|xxxx/);
});

test('日报没有可识别错误码时保留本次执行阶段、上个步骤和交付状态',async t=>{
  const {reportAttempt}=await import('../server/report-failure.mjs');
  const {store,start}=setup(t);
  start('offline');
  const failed={...task,status:'failed',stage:'research',cloudOnly:true,topic:{window:{}},publication:{status:'pending'}};
  const enter=reportAttempt(failed);
  enter('research'); enter('receipt'); enter('verification');
  store.save(failed,new TypeError('private-message'));
  const [result]=outcomes(store);
  assert.deepEqual([result.failure_source,result.last_completed_step,result.delivery_state,result.failure_kind,result.failure_reason],
    ['verification','receipt','candidate','TypeError','REPORT_VERIFY_FAILED']);
  assert.doesNotMatch(JSON.stringify(result),/private/);
});

test('未捕获异常只保留工作台栈位置和内存差值，拒绝上报消息及外部路径',async t=>{
  const {store,start}=setup(t),q=start('offline');
  const {recordRuntimeStart,observeProcessExit}=await import('../server/connection-trace.mjs');
  recordRuntimeStart(store);
  const before=new Set(process.listeners('uncaughtExceptionMonitor'));
  const detach=observeProcessExit(store);
  const err=new TypeError('private-message');
  err.stack='TypeError: private-message\n    at privateFn (/private/server/runtime.mjs:42:6)\n    at /private/unknown.mjs:2:3';
  try { process.listeners('uncaughtExceptionMonitor').find(fn=>!before.has(fn))(err,'uncaughtException'); }
  finally { detach(); }
  const previous=store.setting('monitor-runtime-state');
  assert.doesNotMatch(JSON.stringify(previous),/private/);
  previous.errorFrames.push({filename:'private.mjs',lineno:1,colno:2});
  q.previousSession(previous);
  const row=JSON.parse(store.db.prepare("SELECT data FROM telemetry WHERE key LIKE 'error_summary:%'").get().data);
  assert.equal(row.uncaught_type,'TypeError');
  assert.equal(row.process_rss_delta_mib,previous.rssMiB-previous.initialRssMiB);
  assert.deepEqual(row.stack_trace.map(x=>[x.filename,x.lineno,x.colno]),[['runtime.mjs',42,6]]);
  assert.doesNotMatch(JSON.stringify(row),/private|unknown.mjs/);
});

test('会话降级、扫码重新打开与失败子步骤均遵循白名单',t=>{
  const {store,start}=setup(t), q=start('offline');
  q.startup({step:'ready',feishuChat:{result:'degraded',step:'preset',retried:true,error:'private',code:'private'}});
  q.binding('wechat',false,{entry:'toolbar',reopened:true})('cancelled','authorization',
    {cancelSource:'dialog_close',closeMethod:'escape'});
  const [boot,scan]=outcomes(store);
  assert.deepEqual([boot.feishu_chat_init,boot.feishu_chat_step,boot.feishu_chat_retried,boot.feishu_chat_error],
    ['degraded','preset',true,'other']);
  assert.deepEqual([scan.binding_entry,scan.binding_reopened,scan.binding_close_method],['toolbar',true,'escape']);
  assert.doesNotMatch(JSON.stringify([boot,scan]),/private/);
});

test('启动失败优先尝试送达，重连成功可按同一诊断编号关联，未知错误只保留类别',async t=>{
  const {start,sent,store}=setup(t);
  const q=start('offline');
  const failed=q.startup({source:'plugin',step:'workspace',workspaceLookup:'unavailable',
    workspaceHostCode:'WORKSPACE_PRIVATE_TEXT',workspacePathSource:'private-path'},Error('private-folder'));
  assert.match(failed.incident,/^[0-9a-f]{12}$/);
  await q.flushStartup(failed.uuid);
  assert.equal(sent[0].event.event,'service_result');
  const failedRow=sent[0].event.properties;
  assert.equal(failedRow.startup_diagnostic_id,failed.incident);
  assert.equal(failedRow.startup_isolated,true);
  assert.equal(failedRow.workspace_host_code_family,'workspace');
  assert.doesNotMatch(JSON.stringify(sent),/private/i);
  assert.ok(store.db.prepare('SELECT 1 FROM telemetry WHERE uuid=?').get(failed.uuid));
  const ready=q.startup({source:'panel_retry',step:'ready',registerResult:'reused',workspaceLookup:'matched'});
  const success=outcomes(store).at(-1);
  assert.equal(success.previous_startup_failure_id,failed.incident);
  assert.equal(success.startup_source,'panel_retry');
  assert.equal(success.startup_diagnostic_id,ready.incident);
  assert.notEqual(ready.incident,failed.incident);
  assert.equal(success.workspace_register_result,'reused');
  assert.equal(success.startup_isolated,undefined);
});

test('识别嵌套传输故障、模型并发及未知错误信号，保留结构化超时和限流',async t=>{
  const {modelFailure,modelSignal}=await import('../server/health-metrics.mjs');
  const {store,start}=setup(t),q=start('offline');
  assert.deepEqual(modelFailure({code:'TRANSPORT',cause:{code:'ETIMEDOUT'}}),{category:'AI_TIMEOUT',source:'nested_code'});
  assert.equal(modelFailure({code:'TRANSPORT',cause:{response:{status:429}}}).category,'RATE_LIMIT');
  assert.equal(modelFailure({code:'PRIVATE',message:'DeepSeek Messages transport failed'}).category,'NETWORK_ERROR');
  assert.equal(modelSignal({message:'stream interrupted: private'}),'stream_closed');
  const input={...task,cloudOnly:true,nativeSession:true,status:'failed',stage:'research',topic:{},publication:{status:'pending'},
    terminalId:'private-terminal',nativeSessionId:'private-session',runs:[{modelActive:3}]};
  q.created(input);
  q.task(input,undefined,false,{taskId:task.id,id:input.terminalId,sessionId:input.nativeSessionId,agent:'dsh-native',
    lastTurnReason:'error',modelCategory:'NETWORK_ERROR',modelSignal:modelSignal({cause:{code:'ENOTFOUND',message:'private'}})});
  const data=store.db.prepare("SELECT data FROM telemetry WHERE key LIKE 'report_progress:%' ORDER BY rowid DESC LIMIT 1").get().data;
  const row=JSON.parse(data);
  assert.deepEqual([row.model_active_at_start,row.model_code,row.model_signal],[3,'NETWORK_ERROR','dns']);
  assert.doesNotMatch(data,/private/);
});

test('微信同一上下文状态下连续补发被拒仍可见，策略限制来源与退出资源有边界',t=>{
  const {store,start}=setup(t),q=start('offline');
  const events=name=>store.db.prepare('SELECT data FROM telemetry WHERE key LIKE ? ORDER BY rowid').all(name+':%').map(r=>JSON.parse(r.data));
  const wait={state:'reply',replyReason:'current_rejected',hasContext:true};
  q.retryStatus('wechat','private',task,wait);
  q.retryStatus('wechat','private',task,wait);
  q.retryStatus('wechat','private',task,{...wait,transport:{rejectionContext:'with_context',afterReply:true}});
  q.retryStatus('wechat','private',task,{state:'success',hasContext:true});
  assert.deepEqual(events('retry_status').map(r=>r.reply_rejection_count),[0,1,1]);
  assert.equal(events('retry_status')[1].rejected_after_reply,true);
  for(const policySource of ['user','bot','response','cli','private'])
    q.binding('feishu',false)('failed','setup',{step:'identity_check',reason:'FEISHU_POLICY_RESTRICTED',policySource});
  assert.deepEqual(outcomes(store).map(r=>r.policy_source),['user','bot','response','cli',undefined]);
  q.previousSession({status:'running',phase:'ready',heapPercent:75,heartbeatIntervalMs:90001});
  const last=outcomes(store).at(-1);
  assert.deepEqual([last.process_heap_percent,last.last_heartbeat_interval_ms],[75,90001]);
  assert.doesNotMatch(JSON.stringify(outcomes(store)),/private/);
});

test('飞书登记纳入绑定口径，失败、刷新和个人确认分别结算一次，埋点不含应用资料',async t=>{
  const {FeishuBinding}=await import('../server/feishu-binding.mjs');
  const {applicationRunner,registrationRunner}=await import('./fixtures/fake-feishu-application.mjs');
  const {store,start}=setup(t);
  start('offline');
  const sdk=registrationRunner(),cli=applicationRunner();
  const b=new FeishuBinding({store,run:cli.run,registerApp:sdk.registerApp});
  const events=name=>store.db.prepare('SELECT data FROM telemetry WHERE key LIKE ? ORDER BY rowid').all(name+':%').map(r=>JSON.parse(r.data));
  try {
    b.registration.start();
    sdk.pending[0].reject(Object.assign(new Error('private-token'),{code:'ECONNRESET'}));
    await b.registration.work;
    assert.equal(b.registration.snapshot().status,'failed');
    assert.equal(events('feishu_registration')[0].failure_reason,'NETWORK_ERROR');
    const result=events('service_result').filter(row=>row.metric==='binding');
    assert.equal(result.length,1);
    assert.equal(result[0].binding_phase,'registration');
    assert.equal(result[0].metric_id,events('binding_started')[0].metric_id);
    assert.equal(events('error_summary').find(x=>x.code==='REGISTRATION_FAILED').registration_step,result[0].binding_step);
    b.registration.start({refresh:true});
    sdk.approve();
    await b.registration.work;
    assert.equal(b.registration.snapshot().status,'completed');
    const flow=await b.start();
    await b.complete(flow.flowId);
    const outcomes=events('service_result').filter(row=>row.metric==='binding');
    assert.deepEqual(outcomes.map(x=>x.result),['failed','success']);
    assert.equal(events('binding_started').length,2);
    assert.equal(outcomes[1].includes_registration,true);
    assert.doesNotMatch(JSON.stringify([...events('feishu_registration'),...outcomes,...events('error_summary')]),/private-token|cli_scanned|fixture-secret|ou_scanned/);
  } finally { b.close(); }
});

test('高堆内存、手动主题计划、索引和微信限流诊断只接受类别与计数',async t=>{
  const {store,start}=setup(t),q=start('offline');
  const events=name=>store.db.prepare('SELECT data FROM telemetry WHERE key LIKE ? ORDER BY rowid').all(name+':%').map(r=>JSON.parse(r.data));
  q.pressure({initialHeapMiB:50,heapMiB:140,previousHeapMiB:160,heapPercent:90,indexedSessions:600,pollMaxMs:7,
    processListeners:10,turnTraces:'private-path',session:'private-id'});
  const [sample]=events('runtime_pressure');
  assert.deepEqual([sample.process_heap_delta_mib,sample.process_heap_interval_delta_mib,sample.indexed_session_count,sample.delivery_poll_max_ms],[90,-20,600,7]);
  q.action('topic_plan')(503,{phase:'manual',hostCalled:false,reason:'session',sessionStep:'resolve',
    hostError:Object.assign(new TypeError('private-path'),{code:'private-code'})});
  const plan=events('setup_action').at(-1);
  assert.deepEqual([plan.plan_session_step,plan.plan_error_kind,plan.plan_error_code,plan.host_called],['resolve','TypeError','other',false]);
  q.failure('wechat.agent',{cooldownMs:300000},{turnFailure:'RATE_LIMIT'});
  const {libraryReadError}=await import('../server/library-errors.mjs');
  const safe=libraryReadError({stdout:'{"error":{"code":99991679,"message":"private-path"}}'});
  store.runtimeLog('feishu.index.failed',{code:safe.code,operation:'library',nativeCode:safe.nativeCode,refresh:true});
  const errors=events('error_summary');
  const ai=errors.find(x=>x.code==='AI_CALL_FAILED'),index=errors.find(x=>x.code==='INDEX_FAILED');
  assert.deepEqual([ai.model_code,ai.model_cooldown_ms],['RATE_LIMIT',300000]);
  assert.deepEqual([index.index_kind,index.failure_reason,index.vendor_code],['library','FEISHU_DOCUMENT_DENIED','99991679']);
  assert.doesNotMatch(JSON.stringify([sample,plan,...errors]),/private-/);
});

test('凭据、调度、改期、索引和额度诊断仅上报枚举及计数',t=>{
  const {store,start}=setup(t),q=start('offline');
  const events=name=>store.db.prepare('SELECT data FROM telemetry WHERE key LIKE ? ORDER BY rowid').all(name+':%').map(r=>JSON.parse(r.data));
  q.registration('failed',{step:'credential_storage',reason:'FEISHU_POLICY_RESTRICTED',
    nativeCode:21001,credentialStep:'profile_list',profileConflict:true,lookupRetried:true,cliExitCode:'private',appId:'private'});
  const r=events('feishu_registration')[0];
  assert.deepEqual([r.vendor_code,r.credential_step,r.lookup_retried,r.credential_exit],['21001','profile_list',true,'other']);
  q.binding('feishu',true)('success','confirmed',{personalContinuation:true});
  assert.equal(events('service_result').at(-1).personal_continuation,true);
  q.action('topic_plan')(200,{readinessGap:'schedule',scheduleReady:true,endpointReady:true,readinessChecks:2,periodChanged:true});
  assert.equal(events('setup_action').at(-1).readiness_rechecks,2);
  q.periodRetained();
  q.indexRefresh('analysis','manifest','recovered');
  q.indexRefresh('analysis','private','failed');
  assert.equal(events('topic_period_retained').length,1);
  assert.equal(events('index_refresh_conflict').length,1);
  q.retryStatus('report','private',{...task,retrySource:'manual',retryAfterQuota:true},{state:'quota',attempts:0});
  assert.deepEqual(events('retry_status').map(r=>[r.retry_initiator,r.retry_after_quota]),[['user',true]]);
  assert.doesNotMatch(JSON.stringify(events('%')),/private/);
});
