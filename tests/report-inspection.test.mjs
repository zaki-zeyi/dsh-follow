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
    require:id=>tasks.get(id),save(task){tasks.set(task.id,task);worker.track(task);},
    retry(id,stage,{dailyRecovery}) {
      calls.push([id,stage,dailyRecovery.attempts]);
      this.save({...tasks.get(id),dailyRecovery});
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

test('所有当日报告共享五分钟巡检，每份跨重启最多三次，耗尽后飞书只提醒一次',async()=>{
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
  for (let i=0;i<4;i++) await f.advance();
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
  await f.advance();
  assert.deepEqual(f.calls,[['digest','research',3]]);
  await f.advance(24*3600000);
  assert.equal(f.calls.length,1);
  assert.equal(f.sent.length,0);
});

test('额度不足跨重启暂停自动调研，保存重试、搜索失败、旧会话和其他错误互不影响',async()=>{
  const f=setup();
  for (const id of ['quota','saved','search','different','network']) {
    f.add(id,{industry:{companies:['测试']},nativeSessionId:id,...(id==='saved'?{queuedSave:{}}:{})});
    f.sessions.set(id,{agent:'dsh-native',id,taskId:id,sessionId:id==='different'?'old':id,
      activity:'waiting_input',lastTurnReason:id==='search'?'completed':'error',
      modelCategory:id==='network'?'NETWORK_ERROR':'QUOTA_EXCEEDED'});
  }
  await f.advance();
  f.restart();
  await f.advance();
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
  for(let i=0;i<3;i++)await f.advance();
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
