import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ScheduledRecovery} from '../server/scheduled-recovery.mjs';

function setup() {
  const start = Date.parse('2026-12-17T00:01:00+08:00');
  const app = {mode:'default',appId:'cli_1',ownerOpenId:'ou_1'};
  const root = {folderToken:'root'}, tasks = new Map(), sessions = new Map(), calls = [], sent = [];
  const day = {taskId:'digest'}, store = {
    get:id=>tasks.get(id), terminal:id=>sessions.get(id), setting:()=>undefined,
    runtimeLog(event){throw new Error(event);}
  };
  const service = {
    store,active:new Map(),queue:[],feishuSettings:()=>root,assertStorageLocation(){},
    binding:{applicationSnapshot:()=>app,requireBound:async()=>({openId:'ou_1',appId:'cli_1'}),
      async json(args) {
        if (args[0]==='auth') return {appId:'cli_1',identities:{user:{openId:'ou_1',available:true,verified:true},bot:{available:true,verified:true}}};
        sent.push(args); return {ok:true};
      }},
    topicDigest:{days:()=>({'2026-12-17':day}),tick(){}},
    briefingSchedules:{catchUpMissed:async()=>{}},
    require:id=>tasks.get(id),save(task){worker.prepare(task);tasks.set(task.id,task);worker.track(task);},
    retry(id,stage,{dailyRecovery}) {
      calls.push([id,stage,dailyRecovery.attempts]);
      this.save({...tasks.get(id),dailyRecovery,reportRetry:{state:'running',attempts:dailyRecovery.attempts}});
    },
  };
  let now=start, worker;
  function restart() {
    worker=new ScheduledRecovery(service,()=>now);
    for(const task of tasks.values())worker.track(task);
  }
  restart();
  return {service, sessions, calls, sent, day, restart,
    add(id,fields) {service.save({id,nativeSession:true,cloudOnly:true,createdAt:new Date(start).toISOString(),
      status:'failed',publication:{status:'pending'},feishuApp:app,feishuRoot:root,terminalId:id,...fields});},
    async advance(ms=300000){now+=ms;await worker.tick();}
  };
}

test('所有当日报告按失败后 5、15、30 分钟递增重试，每份跨重启最多三次，耗尽后飞书只提醒一次',async()=>{
  const f=setup();
  const types={industry:{industry:{companies:['甲']}},analysis:{analysis:{companies:['甲','乙']}},
    internal:{internal:{}},weekly:{briefing:{kind:'weekly'}},daily:{briefing:{kind:'daily'}},
    topic:{topic:{topicId:'a',question:'测试'}},dailyTopic:{topic:{topicId:'a',question:'测试',window:{reportDate:'2026-12-17'}}},
    digest:{topicDigest:{date:'2026-12-17',scope:'scope'}}};
  for (const [id,data] of Object.entries(types)) f.add(id,data);
  await f.advance(299999);
  assert.equal(f.calls.length,0);
  await f.advance(1);
  f.restart();
  for (const [index,minutes] of [15,30].entries()) {
    await f.advance(minutes*60000-1);
    assert.equal(f.calls.length,8*(index+1));
    await f.advance(1);
  }
  await f.advance();
  await f.advance();
  for (const id of Object.keys(types)) {
    assert.deepEqual(f.calls.filter(([key])=>key===id).map(([,stage,n])=>[stage,n]),[['research',1],['research',2],['research',3]]);
    assert.equal(f.service.require(id).dailyRecovery.notified,true);
  }
  assert.equal(f.sent.length,8);
  assert.equal(new Set(f.sent.map(args=>args.at(-1))).size,8);
});

test('跳过跨日、取消、已保存、正在续聊及暂停保存的报告，汇总沿用升级前次数',async()=>{
  const f=setup();
  f.day.modelRetries=2;
  f.add('digest',{topicDigest:{scope:'scope',date:'2026-12-17'}});
  for(const [id,fields] of Object.entries({
    prior:{createdAt:'2026-12-16T15:59:59Z'},oldWeekly:{briefing:{kind:'weekly'},createdAt:'2026-12-16T15:59:59Z'},
    cancelled:{status:'interrupted'},published:{publication:{status:'published'}},pending:{previousDelivery:{待核对文档:'url'}},
    paused:{queuedSave:{retryPaused:true}},other:{feishuRoot:{folderToken:'other'}},continuing:{},aborted:{},delivered:{}
  })) f.add(id,{analysis:{companies:['甲','乙']},...fields});
  f.sessions.set('continuing',{activity:'working'});
  f.sessions.set('aborted',{lastTurnReason:'aborted'});
  f.sessions.set('delivered',{delivery:{status:'published'}});
  await f.advance(30*60000);
  assert.deepEqual(f.calls,[['digest','research',3]]);
  await f.advance(24*3600000);
  assert.equal(f.calls.length,1);
  assert.equal(f.sent.length,0);
});

test('额度不足跨重启暂停自动调研，保存重试、搜索失败、旧会话和其他错误互不影响',async()=>{
  const f=setup();
  for (const id of ['quota','auth','missing','saved','search','different','network']) {
    f.add(id,{industry:{companies:['测试']},nativeSessionId:id,...(id==='saved'?{queuedSave:{}}:{})});
    f.sessions.set(id,{agent:'dsh-native',id,taskId:id,sessionId:id==='different'?'old':id,
      activity:'waiting_input',lastTurnReason:id==='search'?'completed':'error',
      modelCategory:id==='auth'?'AUTHENTICATION_ERROR':id==='missing'?'MODEL_NOT_FOUND':id==='network'?'NETWORK_ERROR':'QUOTA_EXCEEDED'});
  }
  await f.advance();
  f.restart();
  await f.advance(15*60000);
  assert.deepEqual(f.calls.map(c=>c[0]),['saved','search','different','network','saved','search','different','network']);
  assert.equal(f.service.require('quota').dailyRecovery,undefined);
  assert.equal(f.sent.length,0);
});

test('当天报告重试耗尽后独立提醒飞书和原微信，跨重启不重复或改投',async()=>{
  const f=setup(), messages=[];
  let online='wx';
  f.service.wechatBinding={canSend:g=>g===online,send:async (g,text)=>{messages.push([g,text]);return true;}};
  f.add('company',{industry:{companies:['公司甲']},wechatGeneration:'wx'});
  f.add('changed',{internal:{},wechatGeneration:'other'});
  for(const minutes of [5,15,30])await f.advance(minutes*60000);
  assert.equal(messages.length,0);
  const bound=f.service.binding.requireBound;
  f.service.binding.requireBound=async()=>{throw Object.assign(Error(),{status:428});};
  await f.advance();
  assert.equal(f.sent.length,0);
  assert.equal(messages.length,1);
  assert.match(messages[0][1],/公司甲.*重试 3 次/);
  f.restart();
  f.service.binding.requireBound=bound;
  await f.advance();
  assert.equal(f.sent.length,2);
  assert.equal(messages.length,1);
  assert.equal(f.service.require('company').dailyRecovery.wechat,'sent');
  online='other';
  f.restart();
  await f.advance();
  await f.advance();
  assert.equal(f.sent.length,2);
  assert.deepEqual(messages.map(([g])=>g),['wx','other']);
  assert.equal(f.calls.length,6);
});

test('微信明确拒收后可重试，超时或进程中断后不盲发，飞书只提醒一次',async()=>{
  const f=setup(), messages=[];
  f.service.store.runtimeLog=()=>{};
  f.service.wechatBinding={canSend:()=>true,send:async (g,text,onError)=>{
    messages.push(g);
    if(g==='timeout') throw new Error('timeout');
    if(messages.filter(id=>id===g).length===1){onError({rejected:true,errcode:403});return false;}
    return true;
  }};
  for (const name of ['timeout','reject','crash']) f.add(name,{internal:{},wechatGeneration:name,
    dailyRecovery:{attempts:3,key:name,...(name==='crash'?{wechat:'unknown'}:{})}});
  await f.advance();f.restart();await f.advance();await f.advance();
  assert.deepEqual(messages,['timeout','reject','reject']);
  assert.equal(f.sent.length,3);
  assert.equal(f.calls.length,0);
  assert.equal(f.service.require('timeout').dailyRecovery.wechat,'unknown');
  assert.equal(f.service.require('reject').dailyRecovery.wechat,'sent');
});

test('关机跨过多个退避点只补一次，离线和未授权均不扣次数，恢复后沿用原截止时间',async()=>{
  const f=setup(),s=f.service;
  f.add('doc',{industry:{companies:['甲']}});
  const first=s.require('doc').reportRetry.nextAt;
  await f.advance(240000);
  f.restart();
  await f.advance(59999);
  assert.equal(f.calls.length,0);
  s.offline=()=>true;
  await f.advance(3600000);
  assert.equal(s.require('doc').reportRetry.state,'network');
  assert.equal(s.require('doc').reportRetry.nextAt,first);
  f.restart();
  s.offline=()=>false;
  const ready=s.binding.requireBound;
  s.binding.requireBound=async()=>{throw Object.assign(Error(),{status:428});};
  await f.advance(0);
  assert.equal(s.require('doc').reportRetry.state,'authorization');
  assert.equal(s.require('doc').dailyRecovery,undefined);
  s.binding.requireBound=ready;
  await f.advance(0);
  assert.equal(f.calls.length,1);
  f.restart();
  await f.advance(899999);
  assert.equal(f.calls.length,1);
  await f.advance(1);
  assert.equal(f.calls.length,2);
});

test('已启动的重试因关机或原授权失效中断，恢复后使用原序号，不重复扣减',async()=>{
  for (const reason of ['restart','authorization']) {
    const f=setup(),s=f.service;
    s.briefingSchedules.get=()=>({enabled:true});
    f.add('doc',{status:reason==='restart'?'interrupted':'failed',resumeReason:reason,
      scheduled:{scheduledFor:'2026-12-17T00:01:00+08:00'},briefing:{kind:'daily'},dailyRecovery:{attempts:3,key:'same'},
      reportRetry:{state:'running',attempts:3}});
    assert.equal(s.require('doc').dailyRecovery.attempts,2);
    f.restart();
    await f.advance(0);
    assert.deepEqual(f.calls,[['doc','research',3]]);
  }
});

test('仅回环和链路本地地址时等待联网，系统查询异常不阻塞工作台',async()=>{
  const {networkCheck}=await import('../server/retry-policy.mjs');
  assert.ok(networkCheck(()=>({lo:[{internal:true}],en:[{address:'fe80::1'},{address:'169.254.5.1'}]}))());
  assert.equal(networkCheck(()=>({en:[{address:'192.168.0.2'}]}))(),false);
  assert.equal(networkCheck(()=>{throw Error('unavailable');})(),false);
});

test('额度不足暂停在原会话记录丢失时仍跨重启有效',async()=>{
  const f=setup();
  f.add('paused',{industry:{companies:['测试']},reportRetry:{state:'quota',attempts:0}});
  f.restart();
  await f.advance(30*60000);
  assert.deepEqual(f.calls,[]);
});
