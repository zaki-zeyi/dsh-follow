import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {reportWindow,briefingTask,BriefingSchedules,scheduleTiming,previousScheduleRun} from '../server/briefings.mjs';
import {startRuntime} from '../server/runtime.mjs';
import {mockHost} from './fixtures/fake-native-host.mjs';
import {until} from './helpers.mjs';
const input={kind:'daily',companies:['后摩智能'],dimensions:['融资'],sources:['公司官网'],requirements:''};
test('FR02 北京时间完整自然日：跨年、闰月、UTC日界、前七个完整自然日',()=>{
 assert.deepEqual(reportWindow('daily',new Date('2026-12-31T16:00:00Z')).start,'2026-12-30T16:00:00.000Z');
 assert.equal(reportWindow('weekly',new Date('2026-11-03T01:00:00Z')).start,'2026-10-26T16:00:00.000Z');
 assert.equal(reportWindow('daily',new Date('2024-03-01T01:00:00Z')).display,'2024-02-29 00:00 至 2024-02-29 23:59（北京时间）');
 assert.equal(reportWindow('weekly',new Date('2026-11-08T15:59:59Z')).end,'2026-11-07T16:00:00.000Z');
 assert.equal(reportWindow('weekly',new Date('2027-01-01T01:00:00Z')).display,'2026-12-25 00:00 至 2026-12-31 23:59（北京时间）');
 assert.equal(reportWindow('weekly',new Date('2026-11-06T01:00:00Z')).display,'2026-10-30 00:00 至 2026-11-05 23:59（北京时间）');
 const daily=briefingTask(input,new Date('2026-12-31T16:00:00Z'));
 assert.equal(daily.direction,'公司追踪日报：2027.01.01日');
 assert.match(daily.prompt,/来源名-YYYYMMDD/);
 assert.match(briefingTask({...input,kind:'weekly'},new Date('2026-12-31T16:00:00Z')).direction,/^周报 · /);
 assert.throws(()=>briefingTask({...input,kind:'research'}));assert.throws(()=>briefingTask({...input,companies:[]}));
});
test('PRD6771 未配置的日报和周报不预选公司，默认全网且不覆盖历史配置',()=>{
 const oldResearch={companies:['后摩智能'],dimensions:['融资'],sources:['全网查询'],requirements:'历史要求'};
 let saved;const service={store:{setting:key=>key==='briefing-schedule'?saved:key==='industry-preferences'?{dimensions:['自定义维度'],sources:['官网']}:null}};
 const schedules=new BriefingSchedules(service,{},'http://localhost');
 for(const kind of ['daily','weekly'])assert.deepEqual(schedules.get(kind).research,{companies:[],dimensions:['自定义维度'],sources:['全网'],requirements:''});
 saved={plans:{daily:{time:'10:15',enabled:false,research:oldResearch},weekly:{time:'11:25',enabled:true}}};
 assert.deepEqual(schedules.get('daily').research,oldResearch);
 assert.ok(schedules.get('weekly').research.companies.includes('后摩智能'));
 assert.deepEqual(schedules.get('weekly').research.sources,['官网']);
});

test('FR02 定时任务显示下一次执行；当天时间已过时不补跑',()=>{
 const before=Date.parse('2026-11-04T00:30:00Z'),after=Date.parse('2026-11-04T01:30:00Z');
 assert.deepEqual(scheduleTiming({kind:'daily',time:'09:00',weekday:5},before),{nextRunAt:'2026-11-04T01:00:00.000Z',todayTimePassed:false});
 assert.deepEqual(scheduleTiming({kind:'daily',time:'09:00',weekday:5},after),{nextRunAt:'2026-11-05T01:00:00.000Z',todayTimePassed:true});
 assert.deepEqual(scheduleTiming({kind:'weekly',time:'09:00',weekday:5},Date.parse('2026-11-06T01:30:00Z')),{nextRunAt:'2026-11-13T01:00:00.000Z',todayTimePassed:true});
});
test('PRD1687 最近一次定时时间计算按北京时间日报和每周周报',()=>{
 assert.equal(previousScheduleRun({kind:'daily',time:'09:00',weekday:5},Date.parse('2026-11-04T01:30:00Z')),'2026-11-04T01:00:00.000Z');
 assert.equal(previousScheduleRun({kind:'weekly',time:'09:00',weekday:5},Date.parse('2026-11-06T01:30:00Z')),'2026-11-06T01:00:00.000Z');
 assert.equal(previousScheduleRun({kind:'weekly',time:'09:00',weekday:5},Date.parse('2026-11-08T01:30:00Z')),'2026-11-06T01:00:00.000Z');
});
async function setup(updated=false,receiptExtras={}){
 const dir=mkdtempSync(resolve(tmpdir(),'briefings-')),host=mockHost();const records=new Map();
 host.schedule={async create(sessionId,v){const r={...v,id:'schedule-'+records.size};records.set(r.id,{sessionId,...r});return r;},async delete({id}){records.delete(id);return {deleted:true};}};
 const messages=[];let failNotice=false;
  const f=await startRuntime({port:0,dataDir:dir,env:{RESEARCH_MODE:'native'},host,binding:{requireBound:async()=>({openId:'ou_fixture',appId:'cli_fixture'}),json:async(args,app)=>{if(args[0]==='auth')return{appId:'cli_fixture',identities:{bot:{status:'ready',available:true,verified:true},user:{openId:'ou_fixture',available:true}}};if(failNotice)throw new Error('fixture denied');messages.push({args,app});return{ok:true,data:{message_id:'om_fixture'}};},applicationSnapshot:()=>({mode:'default'}),close(){}}});
 host.sessionController.prompt=async r=>{host.emit(r.sessionId,'turn/start');const p=readFileSync(/请读取 (.+)，按照/.exec(r.content[0].text)[1],'utf8');assert.match(p,/披露日未知/);assert.match(p,/本日无更新|本周无更新/);assert.match(p,/冲突/);writeFileSync(/原子更新 (.+)，本次 requestId/.exec(p)[1],JSON.stringify({requestId:/本次 requestId 固定为 ([a-f0-9-]+)/.exec(p)[1],status:'published',folderToken:'Root123',reportFolderToken:p.includes('【日报】')?'Daily123':'Weekly123',url:'https://example.feishu.cn/docx/Report123',noUpdates:!updated,partial:false,...(updated?{libraryFolderToken:'Library123',manifestUrl:'https://example.feishu.cn/docx/Manifest123',companies:[{name:'后摩智能',url:'https://example.feishu.cn/docx/Company123',dimensions:['融资'],added:1,conflicts:0}]}:{}),...receiptExtras}));host.emit(r.sessionId,'turn/end',{kind:'completed'});};
 return {...f,host,records,messages,failNotice:v=>{failNotice=v;},async close(){await f.close();rmSync(dir,{recursive:true,force:true});}};
}
test('FR02 API 原生会话交付、独立历史、无更新回执、报告链接与续聊',async()=>{
 const f=await setup();try{
 const post=()=>fetch(f.url+'/api/briefings',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':'once'},body:JSON.stringify(input)});
 const t=await(await post()).json();await until(()=>f.service.require(t.id).status==='ready');assert.equal((await(await post()).json()).id,t.id);assert.equal(f.host.created,1);
 const done=f.service.require(t.id);assert.equal(done.publication.noUpdates,true);assert.ok(done.nativeSessionId);assert.equal(done.report,null);
 const list=await(await fetch(f.url+'/api/briefings?kind=daily')).json();assert.equal(list.items.length,1);assert.equal((await(await fetch(f.url+'/api/briefings?kind=weekly')).json()).items.length,0);
 assert.equal((await fetch(f.url+`/api/tasks/${t.id}/session`)).status,200);
 }finally{await f.close();}
});
test('FR02 官方 Schedule 默认时间、修改与停用、重复触发幂等',async()=>{
 const f=await setup();try{
 const s=f.service.briefingSchedules;assert.equal(s.get().daily,'10:00');assert.equal(s.get().weekly,'10:00');assert.equal(s.get().weekday,5);
 const v={daily:'09:01',weekly:'09:30',weekday:5,enabled:true,research:{...input}};delete v.research.kind;
 await s.save(v);assert.equal(f.records.size,2);const daily=[...f.records.values()][0];assert.equal(daily.daily.time_zone,'Asia/Shanghai');assert.equal(daily.daily.time,'09:01:00');assert.match(daily.prompt,/briefing-endpoint.json/);
 const a=await s.trigger('daily'),b=await s.trigger('daily');assert.equal(a.id,b.id);await until(()=>f.service.require(a.id).status==='ready');
 await s.save({...v,enabled:false});assert.equal(f.records.size,0);await assert.rejects(()=>s.trigger('daily'),/未启用/);
 }finally{await f.close();}
});

for (const kind of ['daily', 'weekly']) test(`${kind} 定时触发时授权不可用：保留计划和原周期；恢复原身份后重试同一任务`, async () => {
  const f = await setup();
  try {
    const schedules = f.service.briefingSchedules;
    const original = { mode: 'custom', appId: 'cli_fixture', profile: 'test-original', ownerOpenId: 'ou_fixture' };
    let application = original, granted = true;
    f.service.binding.applicationSnapshot = () => application;
    f.service.binding.requireBound = async () => {
      if (!granted) throw Object.assign(new Error('private error must not be saved'), { status: 428 });
      return { appId: application.appId, openId: application.ownerOpenId };
    };
    const { kind: _inputKind, ...research } = input;
    await schedules.save({ kind, time: '09:30', enabled: true, research });
    const record = schedules.get().records[kind];
    granted = false;
    const due = new Date('2026-12-04T01:30:00.000Z');
    application = { mode: 'default' };
    await assert.rejects(schedules.trigger(kind, { scheduledFor: due }), error => error.status === 428);
    assert.equal(f.service.store.list().length, 0);
    application = original;
    const [a, b] = await Promise.all([schedules.trigger(kind, { scheduledFor: due }), schedules.trigger(kind, { scheduledFor: due })]);
    assert.equal(a.id, b.id);
    assert.equal(a.status, 'failed');
    assert.match(a.error, /恢复原应用和账号/);
    assert.equal(a.runs.length, 0);
    assert.equal(a.scheduled.scheduledFor, due.toISOString());
    assert.equal(a.briefing.window.end, reportWindow(kind, due).end);
    assert.equal(schedules.get(kind).enabled, true);
    assert.deepEqual(schedules.get().records[kind], record);
    assert.equal(f.host.created, 1); // One schedule session; no research session yet.
    assert.equal(f.messages.length, 0);
    assert.equal((await (await fetch(f.url + '/api/briefings?kind=' + kind)).json()).items[0].id, a.id);
    assert.equal((await fetch(f.url + '/api/briefings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) })).status, 428);
    const retry = () => fetch(`${f.url}/api/tasks/${a.id}/retry`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ stage: 'research' }) });
    assert.equal((await retry()).status, 428);
    granted = true;
    application = { ...original, ownerOpenId: 'ou_other' };
    assert.equal((await retry()).status, 409);
    assert.equal(f.service.require(a.id).runs.length, 0);
    application = original;
    assert.equal((await retry()).status, 202);
    await until(() => f.service.require(a.id).status === 'ready');
    assert.equal(f.service.require(a.id).runs.length, 1);
    assert.equal(f.service.require(a.id).briefing.window.end, a.briefing.window.end);
    assert.equal((await schedules.trigger(kind, { scheduledFor: due })).id, a.id);
  } finally { await f.close(); }
});

test('PRD7974 启动公司追踪自动启用默认日报和周报，API 老调用和幂等重放不重复注册',async()=>{
  const f=await setup();try{
    const {kind,...research}=input;
    const body={...research,requirements:'比较最近的融资',prompt:'这是单次调研的自定义提示，不进入周期计划。'};
    const post=(key,interactive=false)=>fetch(f.url+'/api/industry/tasks',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key,...(interactive?{'X-Start-Briefing-Schedules':'true'}:{})},body:JSON.stringify(body)});
    const legacy=await (await post('legacy')).json();
    assert.equal(legacy.autoBriefings,undefined);
    assert.equal((await (await post('legacy',true)).json()).autoBriefings,undefined);
    assert.equal(f.records.size,0);
    const replies=await Promise.all([post('one-click',true),post('one-click',true)]);
    assert.ok(replies.every(response=>response.status===202));
    const [a,b]=await Promise.all(replies.map(response=>response.json()));
    assert.ok(a.id);assert.equal(a.id,b.id);
    assert.deepEqual([a,b].flatMap(task=>task.autoBriefings?[task.autoBriefings]:[]),[{daily:'enabled',weekly:'enabled'}]);
    assert.equal(f.records.size,2);
    const [daily,weekly]=[...f.records.values()];
    assert.deepEqual(daily.daily,{time:'10:00:00',time_zone:'Asia/Shanghai'});
    assert.deepEqual(weekly.weekly,{time:'10:00:00',time_zone:'Asia/Shanghai',weekdays:[5]});
    const s=f.service.briefingSchedules;
    assert.deepEqual(s.get('daily').research,{...research,requirements:'比较最近的融资'});
    assert.equal(f.service.require(a.id).industry.prompt,body.prompt);
    await s.stop('weekly');
    const saved=f.service.store.setting('briefing-schedule');
    assert.deepEqual((await (await post('new-research',true)).json()).autoBriefings,{daily:'unchanged',weekly:'unchanged'});
    assert.deepEqual(f.service.store.setting('briefing-schedule'),saved);
  }finally{await f.close();}
});

test('PRD7974 保留已停用的自定义计划，新增计划登记失败不隐瞒已受理任务',async()=>{
  const f=await setup();try{
    const s=f.service.briefingSchedules,{kind,...research}=input;
    await s.save({kind:'daily',time:'08:15',enabled:false,research});
    f.host.schedule.create=async()=>{throw new Error('fixture rejected');};
    const response=await fetch(f.url+'/api/industry/tasks',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':'partial','X-Start-Briefing-Schedules':'true'},body:JSON.stringify(research)});
    assert.equal(response.status,202);
    const task=await response.json();
    assert.ok(f.service.store.get(task.id));
    assert.deepEqual(task.autoBriefings,{daily:'unchanged',weekly:'unconfirmed'});
    assert.equal(s.get('daily').time,'08:15');assert.equal(s.get('daily').enabled,false);
    assert.equal(s.get('weekly').enabled,false);assert.equal(f.records.size,0);
  }finally{await f.close();}
});

test('PRD7974 登记期间切换飞书账号不激活自动追踪',async()=>{
  const f=await setup();try{
    const {kind,...research}=input,s=f.service.briefingSchedules;
    const create=f.host.schedule.create.bind(f.host.schedule);
    f.host.schedule.create=async (...args)=>{
      const record=await create(...args);
      f.service.binding.applicationSnapshot=()=>({mode:'default',ownerOpenId:'ou_other'});
      return record;
    };
    const response=await fetch(f.url+'/api/industry/tasks',{method:'POST',headers:{'Content-Type':'application/json','X-Start-Briefing-Schedules':'true'},body:JSON.stringify(research)});
    assert.equal(response.status,202);
    assert.deepEqual((await response.json()).autoBriefings,{daily:'unconfirmed',weekly:'unconfirmed'});
    assert.equal(s.get('daily').enabled,false);assert.equal(s.get('weekly').enabled,false);
    assert.equal(f.records.size,0);
  }finally{await f.close();}
});

test('PRD6834 关闭定时追踪只停所选计划，保留配置和已交付的报告',async()=>{
  const f=await setup();try{
    const s=f.service.briefingSchedules,{kind,...research}=input;
    await s.save({kind:'daily',time:'10:10',enabled:true,research});
    await s.save({kind:'weekly',time:'09:30',weekday:4,enabled:true,research});
    const task=await s.trigger('daily');await until(()=>f.service.require(task.id).status==='ready');
    const stop=()=>fetch(f.url+'/api/briefings/schedule?kind=daily',{method:'DELETE'});
    const originalDelete=f.host.schedule.delete;
    f.host.schedule.delete=async()=>{throw new Error('fixture cannot stop');};
    assert.equal((await stop()).status,503);assert.equal(s.get('daily').enabled,true);
    f.host.schedule.delete=originalDelete;
    for(let n=0;n<2;n++){
      const response=await stop();assert.equal(response.status,200);
      const stopped=await response.json();assert.equal(stopped.enabled,false);assert.equal(stopped.time,'10:10');assert.deepEqual(stopped.research,research);
    }
    assert.equal(f.records.size,1);assert.equal(s.get('weekly').enabled,true);
    await assert.rejects(()=>s.trigger('daily'),/未启用/);
    assert.equal(f.service.require(task.id).status,'ready');
    assert.equal((await fetch(f.url+'/api/briefings/schedule?kind=unknown',{method:'DELETE'})).status,400);
  }finally{await f.close();}
});

test('PRD512 日报自动增量同步全量信息库，重复调研复用公司链接，FR01历史保持独立',async()=>{
 const f=await setup(true);try{
 const a=await f.service.createAuthorized(briefingTask(input));await until(()=>f.service.require(a.id).status==='ready');
 const lib=await(await fetch(f.url+'/api/industry/library')).json();assert.equal(lib.companies.length,1);assert.equal(lib.companies[0].name,'后摩智能');assert.equal(lib.companies[0].taskId,a.id);
 const b=await f.service.createAuthorized(briefingTask({...input,kind:'weekly'}));await until(()=>f.service.require(b.id).status==='ready');assert.equal((await(await fetch(f.url+'/api/industry/library')).json()).companies.length,1);
 assert.equal(f.service.require(b.id).industryLibrary.companies[0].url,lib.companies[0].url);assert.equal(f.service.require(a.id).industry,undefined);
 assert.throws(()=>f.service.rememberBriefing(f.service.require(a.id),{status:'published',reportFolderToken:'Daily123',noUpdates:false,partial:false}),/增量同步/);
 assert.throws(()=>f.service.rememberBriefing(f.service.require(a.id),{status:'published',reportFolderToken:'Daily123',noUpdates:true,partial:true}),/缺口/);
 }finally{await f.close();}
});

test('最新PRD 日报/周报定时配置分别保存，启停互不影响，自定义Prompt按当期解析',async()=>{
 const f=await setup();try{const schedules=f.service.briefingSchedules;
 await schedules.save({kind:'daily',time:'09:15',enabled:true,research:{companies:['后摩智能'],dimensions:['融资'],sources:['公司官网'],requirements:'日报要求',prompt:'统计 {{时间范围}} 动态并更新全量信息库。'}});
 const dailyId=schedules.get().records.daily.id;
 await schedules.save({kind:'weekly',time:'10:30',weekday:5,enabled:true,research:{companies:['光羽芯辰'],dimensions:['技术'],sources:['芯东西'],requirements:'周报要求'}});
 assert.equal(schedules.get().records.daily.id,dailyId);assert.equal(schedules.get('daily').research.requirements,'日报要求');assert.equal(schedules.get('weekly').research.companies[0],'光羽芯辰');
 await schedules.save({kind:'weekly',time:'10:30',weekday:5,enabled:false,research:schedules.get('weekly').research});
 assert.equal(schedules.get('daily').enabled,true);assert.equal(f.records.size,1);
 const t=await schedules.trigger('daily');assert.ok(!t.prompt.includes('{{时间范围}}'));await until(()=>f.service.require(t.id).status==='ready');
 }finally{await f.close();}
});
test('最新PRD 机器人按任务绑定身份通知，无更新/报告链接，失败独立重试且不重复调研',async()=>{
 const f=await setup();try{
 f.failNotice(true);const t=await f.service.createAuthorized(briefingTask(input));await until(()=>f.service.require(t.id).notification?.status==='failed');
 assert.equal(f.service.require(t.id).status,'ready');f.failNotice(false);await Promise.all([f.service.notifications.send(t.id),f.service.notifications.send(t.id)]);
 assert.equal(f.messages.length,1);const m=f.messages[0];assert.ok(m.args.includes('bot'));assert.ok(m.args.includes('ou_fixture'));assert.ok(m.args.some(a=>a.includes('本日无更新')));assert.equal(m.app.appId,'cli_fixture');
  assert.equal(f.service.require(t.id).notification.messageId,'om_fixture');
 await f.service.notifications.send(t.id);assert.equal(f.messages.length,1);assert.equal(f.service.require(t.id).runs.length,1);
 }finally{await f.close();}
 const f2=await setup(true);try{const t=await f2.service.createAuthorized(briefingTask(input));await until(()=>f2.service.require(t.id).notification?.status==='sent');assert.ok(f2.messages[0].args.some(a=>a.includes('https://example.feishu.cn/docx/Report123')));}finally{await f2.close();}
});

test('PRD1687 DSH服务重启错过定时时间后补发一次，已有任务和配置生效前时段不重复触发',async()=>{
 const f=await setup();try{
  const schedules=f.service.briefingSchedules;
  const research={companies:['后摩智能'],dimensions:['融资'],sources:['公司官网'],requirements:''};
  await schedules.save({kind:'daily',time:'09:00',enabled:true,research});
  const saved=f.service.store.setting('briefing-schedule');
  saved.plans.daily.activatedAt='2026-11-03T00:00:00.000Z';f.service.store.saveSetting('briefing-schedule',saved);
  const first=await schedules.catchUpMissed(Date.parse('2026-11-04T01:30:00Z'));
  assert.equal(first.length,1);assert.equal(first[0].briefing.kind,'daily');
  assert.equal(f.service.require(first[0].id).briefing.window.end,'2026-11-03T16:00:00.000Z');
  const again=await schedules.catchUpMissed(Date.parse('2026-11-04T01:40:00Z'));assert.equal(again.length,0);
  const late=f.service.store.setting('briefing-schedule');late.plans.daily.activatedAt='2026-11-04T01:20:00.000Z';f.service.store.saveSetting('briefing-schedule',late);
  const beforeActivation=await schedules.catchUpMissed(Date.parse('2026-11-04T01:30:00Z'));assert.equal(beforeActivation.length,0);
 }finally{await f.close();}
});

test('通知拒绝在绑定账号切换后发送，不回退其他用户',async()=>{const f=await setup();try{f.service.binding.json=async()=>({appId:'cli_other',identities:{user:{available:true,openId:'ou_other'}}});const t=await f.service.createAuthorized(briefingTask(input));await until(()=>f.service.require(t.id).notification?.status==='failed');assert.equal(f.messages.length,0);assert.equal(f.service.require(t.id).status,'ready');}finally{await f.close();}});

test('通知拒绝在机器人身份不可用时发送，并给出重新绑定指引',async()=>{const f=await setup();try{f.service.binding.json=async()=>({appId:'cli_fixture',identities:{bot:{status:'missing',available:false,verified:false},user:{available:true,openId:'ou_fixture'}}});const t=await f.service.createAuthorized(briefingTask(input));await until(()=>f.service.require(t.id).notification?.status==='failed');assert.equal(f.messages.length,0);assert.match(f.service.require(t.id).notification.error,/im:message:send_as_bot/);}finally{await f.close();}});

test('PRD1767 机器人权限错误保留安全诊断并引导更新应用',async()=>{const f=await setup();try{f.service.binding.json=async args=>{if(args[0]==='auth')return{appId:'cli_fixture',identities:{bot:{status:'ready',available:true,verified:true},user:{openId:'ou_fixture',available:true}}};const error=new Error('command failed');error.stderr=JSON.stringify({ok:false,error:{type:'authorization',subtype:'app_scope_not_applied',code:99991672,message:'private upstream detail',missing_scopes:['im:message:send_as_bot']}});throw error;};const t=await f.service.createAuthorized(briefingTask(input));await until(()=>f.service.require(t.id).notification?.status==='failed');const notification=f.service.require(t.id).notification;assert.match(notification.error,/im:message:send_as_bot/);assert.match(notification.error,/重试通知/);assert.equal(notification.diagnostic.code,'99991672');assert.deepEqual(notification.diagnostic.missingScopes,['im:message:send_as_bot']);assert.ok(!notification.error.includes('private upstream detail'));assert.equal(f.messages.length,0);}finally{await f.close();}});

test('PRD1767 切换应用后历史任务不向旧账号发送通知',async()=>{const f=await setup();try{f.failNotice(true);const t=await f.service.createAuthorized(briefingTask(input));await until(()=>f.service.require(t.id).notification?.status==='failed');f.failNotice(false);f.service.binding.applicationSnapshot=()=>({mode:'default',appId:'cli_new_fixture',profile:'research-new'});await f.service.notifications.send(t.id);assert.equal(f.messages.length,0);assert.match(f.service.require(t.id).notification.error,/绑定.*发生变化/);}finally{await f.close();}});

test('PRD1814 服务重启后补发定时日报的机器人消息',async()=>{const f=await setup();try{f.failNotice(true);const t=await f.service.createAuthorized(briefingTask(input),'scheduled-notification-retry',{scheduled:{kind:'daily',scheduledFor:'2026-11-04T01:00:00.000Z'}});await until(()=>f.service.require(t.id).status==='ready'&&f.service.require(t.id).notification?.status==='failed');f.failNotice(false);f.service.recover();await until(()=>f.service.require(t.id).notification?.status==='sent');assert.equal(f.messages.length,1);assert.equal(f.service.require(t.id).scheduled.kind,'daily');assert.equal(f.service.require(t.id).runs.length,1);}finally{await f.close();}});

test('不合法的已发布回执不能绕过缺口校验并发送无更新通知',async()=>{const f=await setup(false,{noUpdates:true,partial:true});try{const t=await f.service.createAuthorized(briefingTask(input));await until(()=>f.service.require(t.id).status==='failed');assert.equal(f.messages.length,0);assert.match(f.service.require(t.id).error,/缺口/);}finally{await f.close();}});
