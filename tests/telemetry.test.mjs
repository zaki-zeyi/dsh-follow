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
  store.save({ ...task, publication: { ...task.publication, partial: true } });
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
  assert.doesNotMatch(JSON.stringify(sent), /private-/);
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
  for (const override of [{ CI: 'true' }, { NODE_TEST_CONTEXT: 'child' }, { RESEARCH_MODE: 'demo' }, { DO_NOT_TRACK: '1' }, { DSH_FOLLOW_TELEMETRY: '0' }]) {
    assert.equal(startTelemetry(store, '1', { ...env, ...override }), undefined);
  }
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
