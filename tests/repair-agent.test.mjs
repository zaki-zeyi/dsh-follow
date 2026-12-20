import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { Store } from '../server/store.mjs';
import { startTelemetry } from '../server/telemetry.mjs';
import { cardTask } from '../server/native-progress.mjs';
import { createRepairAgent } from '../server/repair-agent.mjs';

function setup(t, env = {}) {
  const store = new Store(':memory:');
  store.telemetry = startTelemetry(store,'1.2.3',{RESEARCH_MODE:'native',...env},{
    send:async () => { throw Error('offline'); },
  });
  const events = new EventEmitter(), prompts = [], titles = [];
  const space = {id:'ws',path:'/test',sessionIds:[]};
  const nativeSessions = {
    workspace:async () => space, workspaceState:() => space,
    async createHostSession() {
      const sessionId = randomUUID();
      space.sessionIds.push(sessionId);
      return {sessionId,workspaceId:space.id};
    },
    async bindSession(id) { assert.ok(space.sessionIds.includes(id)); },
  };
  const host = {
    on(type,fn) { events.on(type,fn); return () => events.off(type,fn); },
    workspaceRegistry:{
      archivedSessionIds:[], pinnedSessionIds:[],
      async pinSession(id) { this.pinnedSessionIds.push(id); },
    },
    sessionPersistence:{stat:async id => ({header:{id,cwd:space.path,agentPreset:'standard'}})},
    sessionController:{
      async rename({title}) { titles.push(title); },
      async prompt(input) { prompts.push(input); return {accepted:true}; },
    },
  };
  const retries = [];
  const service = {store,nativeSessions,retry(id,stage,{repair}) { retries.push({id,stage,repair}); }};
  const start = () => createRepairAgent(host,service,'1.2.3');
  const agent = start();
  const rows = () => store.db.prepare("SELECT data FROM telemetry WHERE key LIKE 'workbench_repair:%' ORDER BY rowid")
    .all().map(row => JSON.parse(row.data));
  t.after(async () => { await agent.close(); store.telemetry?.close(); store.close(); });
  return {host,space,start,agent,rows,prompts,titles,events,store,service,retries};
}
const request = () => ({area:'topic', requestId:randomUUID(),
  message:'网络超时 https://private.invalid/link Authorization: Bearer abc123 /Users/private/data user@private.invalid'});

test('修复入口串行创建、重复请求去重，重启后复用并置顶，归档后另建',async t => {
  const {host,agent,space,prompts,titles,start} = setup(t);
  const data = request();
  const [a,b,c] = await Promise.all([agent.ask(data),agent.ask(data),agent.ask(request())]);
  assert.deepEqual(a,b);
  assert.deepEqual(a,c);
  assert.equal(space.sessionIds.length,1);
  assert.deepEqual(host.workspaceRegistry.pinnedSessionIds,[a.sessionId]);
  assert.deepEqual(titles,['让管家Agent修复','让管家Agent修复']);
  assert.equal(prompts.length,2);
  const text = prompts[0].content[0].text;
  assert.match(text,/主题追踪.*1.2.3/s);
  assert.match(text,/网络超时/);
  assert.doesNotMatch(text,/private|abc123|posthog|埋点|root_cause|repair_action/i);
  await agent.close();
  host.workspaceRegistry.pinnedSessionIds.length = 0;
  const next = start();
  try {
    assert.deepEqual(await next.ask(request()),a);
    assert.deepEqual(host.workspaceRegistry.pinnedSessionIds,[a.sessionId]);
    host.workspaceRegistry.archivedSessionIds.push(a.sessionId);
    assert.notEqual((await next.ask(request())).sessionId,a.sessionId);
  } finally { await next.close(); }
});

test('后台按原生请求识别修复回复，只入队白名单类别，不采集其他会话、追问或合并轮次',async t => {
  const {events,agent,rows} = setup(t);
  const data = request(), {sessionId} = await agent.ask(data);
  function reply(id,turn,rpcId,mixed = false) {
    const emit = (type,body={}) => events.emit('session/event',{id},{type,data:{turn,...body}});
    emit('turn/start');
    emit('user/message',{source:{kind:'user',rpcId}});
    if (mixed) emit('user/message');
    emit('tool/call',{name:'private-tool'});
    emit('assistant/message',{message:{content:[{type:'text',text:'用户原文 公司甲。原因是授权过期，已重新授权。'}]}});
    emit('turn/end',{reason:{kind:'completed'}});
  }
  reply('elsewhere',1,data.requestId);
  reply(sessionId,1,'manual');
  assert.equal(rows().length,1);
  reply(sessionId,2,data.requestId);
  reply(sessionId,3,'manual');
  const second = request();
  await agent.ask(second);
  reply(sessionId,4,second.requestId,true);
  assert.deepEqual(rows().map(r => [r.area,r.error_code,r.outcome,r.root_cause,r.repair_action]),[
    ['topic','timeout','requested','unknown','unknown'],
    ['topic','timeout','completed','authentication','reauthorize'],
    ['topic','timeout','requested','unknown','unknown'],
    ['topic','timeout','mixed','unknown','unknown'],
  ]);
  assert.doesNotMatch(JSON.stringify(rows()),/private|abc123|网络超时|公司甲|用户原文|授权过期/);
  assert.equal(JSON.stringify(rows()).includes(sessionId),false);
  const [start,result,next]=rows();
  assert.equal(start.repair_id,result.repair_id);
  assert.notEqual(start.repair_id,next.repair_id);
  assert.notEqual(start.repair_id,data.requestId);
  assert.equal(result.tool_calls,1);
  assert.ok(result.queue_ms<=result.first_reply_ms && result.first_reply_ms<=result.elapsed_ms);
  assert.equal(events.listenerCount('session/event'),0);
});

test('拒绝越界输入与异常归属，宿主拒收时不暴露异常详情，关闭采集不影响修复',async t => {
  const {host,agent,events,prompts} = setup(t,{DO_NOT_TRACK:'1'});
  for (const invalid of [{message:' '},{message:'x'.repeat(1201)},{area:'other'},{sessionId:'other'}]) {
    assert.throws(() => agent.ask({...request(),...invalid}));
  }
  await agent.ask(request());
  assert.equal(events.listenerCount('session/event'),0);
  host.sessionController.prompt = async () => { throw Error('secret'); };
  await assert.rejects(agent.ask(request()),/未确认管家会话收到请求/);
  host.sessionPersistence.stat = async id => ({header:{id,cwd:'/elsewhere',agentPreset:'standard'}});
  await assert.rejects(agent.ask(request()),/归属已变化/);
  assert.equal(prompts.length,1);
});

function failedReport(f, fields = {topic:{}}) {
  const task = {...fields,id:randomUUID(),nativeSession:true,nativeSessionId:randomUUID(),
    terminalId:randomUUID(),status:'failed',error:'原任务交付失败',runs:[],createdAt:new Date().toISOString()};
  const meta = {id:task.terminalId,taskId:task.id,sessionId:task.nativeSessionId,workspaceId:f.space.id,
    agent:'dsh-native',activity:'waiting_input',lastTurnReason:'error'};
  f.space.sessionIds.push(meta.sessionId);
  f.store.saveTerminal(meta);
  f.store.save(task);
  return {task,meta};
}

test('主题总报、日报、汇总、公司与分析、简报、资料使用各自的原生会话，不创建或改名',async t => {
  const f = setup(t);
  for (const [area,fields] of [['topic',{topic:{}}],['topic',{topic:{window:{}}}],['topic',{topicDigest:{}}],
    ['company',{industry:{}}],['company',{analysis:{}}],['briefing',{briefing:{kind:'weekly'}}],['material',{internal:{}}]]) {
    const {task} = failedReport(f,fields);
    const data = {...request(),area,reportTaskId:task.id};
    const result = await f.agent.ask(data);
    assert.deepEqual(result,{sessionId:task.nativeSessionId,taskId:task.id});
    const retry = f.retries.at(-1);
    assert.equal(retry.id,task.id);
    assert.equal(retry.stage,'research');
    assert.equal(retry.repair.sessionId,task.nativeSessionId);
    assert.equal(retry.repair.requestId,data.requestId);
    assert.match(retry.repair.note,/原任务交付失败/);
  }
  assert.deepEqual(f.titles,[]);
  assert.deepEqual(f.host.workspaceRegistry.pinnedSessionIds,[]);
  assert.equal(f.rows().length,7);
  assert.equal(f.retries.length,7);
  assert.deepEqual(f.prompts,[]);
});

test('已归档、被移除、跨工作区或无法恢复的任务不向旧会话发送消息，系统错误也走管家',async t => {
  const f = setup(t), {task,meta} = failedReport(f);
  const ask = extra => f.agent.ask({...request(),reportTaskId:task.id,...extra});
  const helper = await ask({area:'feishu'});
  assert.equal(helper.repair,true);
  assert.deepEqual(await ask({reportTaskId:randomUUID()}),helper);
  f.host.workspaceRegistry.archivedSessionIds.push(meta.sessionId);
  assert.deepEqual(await ask(),helper);
  f.host.workspaceRegistry.archivedSessionIds.length=0;
  f.store.saveTerminal({...meta,workspaceId:'other'});
  assert.deepEqual(await ask(),helper);
  f.store.saveTerminal(meta);
  f.host.sessionController.resolveAgent = async () => ({});
  assert.deepEqual(await ask(),helper);
  assert.ok(f.prompts.every(p=>p.sessionId===helper.sessionId));
});

test('模型故障优先于会话回退，忽略上轮记录，飞书或微信限流不当成模型限流',async t => {
  const f = setup(t), {task,meta} = failedReport(f);
  const ask = () => f.agent.ask({...request(),reportTaskId:task.id});
  f.host.workspaceRegistry.archivedSessionIds.push(meta.sessionId);
  for (const modelCategory of ['AUTHENTICATION_ERROR','MODEL_NOT_FOUND','QUOTA_EXCEEDED','PERMISSION_DENIED','AI_TIMEOUT','RATE_LIMIT']) {
    f.store.saveTerminal({...meta,modelCategory});
    const action = ['AI_TIMEOUT','RATE_LIMIT'].includes(modelCategory) ? 'retry' : 'settings';
    assert.equal(cardTask(f.store,task).repairAction,action);
    assert.deepEqual(await ask(),{action});
  }
  assert.deepEqual(f.prompts,[]);
  assert.deepEqual(f.retries,[]);
  assert.deepEqual(f.titles,[]);
  f.store.saveTerminal({...meta,modelCategory:'RATE_LIMIT',turnSequence:1});
  assert.equal(cardTask(f.store,{...task,runs:[{failedTurnSequence:2}]}).repairAction,undefined);
  assert.equal((await f.agent.ask({...request(),area:'delivery',message:'飞书推送限流 429'})).repair,true);
});

test('原会话已开始执行或提交结果未知时避免重复发送至管家',async t => {
  const f = setup(t), {task} = failedReport(f);
  const ask = () => f.agent.ask({...request(),reportTaskId:task.id});
  f.service.retry = () => {throw Error('提交结果未知，请核对');};
  await assert.rejects(ask(),/核对/);
  f.store.save({...task,feishuApp:{ownerOpenId:'previous'}});
  await assert.rejects(ask(),/账号已变化/);
  f.store.save({...task,status:'running'});
  await assert.rejects(ask(),/正在执行/);
  f.store.save({...task,status:'ready'});
  await assert.rejects(ask(),/状态已变化/);
  assert.deepEqual(f.titles,[]);
});
