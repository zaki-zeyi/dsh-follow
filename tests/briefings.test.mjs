import { parseHandoff } from '../scripts/fixtures/agent-result.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {reportWindow,briefingPrompt,briefingTask,briefingCloudPrompt,BriefingSchedules,scheduleTiming,previousScheduleRun} from '../server/briefings.mjs';
import {startRuntime} from '../server/runtime.mjs';
import {mockHost} from './fixtures/fake-native-host.mjs';
import {until} from './helpers.mjs';
import {libraryMergeBlock, reportRequirements} from './fixtures/prd-9159-prompts.mjs';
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
 assert.match(briefingCloudPrompt(daily,{}),/来源名-YYYYMMDD/);
 assert.match(briefingTask({...input,kind:'weekly'},new Date('2026-12-31T16:00:00Z')).direction,/^公司追踪周报：/);
 assert.throws(()=>briefingTask({...input,kind:'research'}));assert.throws(()=>briefingTask({...input,companies:[]}));
});
test('PRD9159 日报默认提示词展开 PRD 引用，周报只替换报告周期',()=>{
 const daily = `帮我统计【时间范围】内,【后摩智能、光羽芯辰】在【全网、公司官网】的【融资、技术路线】的相关动态，并满足【保留来源】，保存到飞书云盘根目录的【公司追踪】的【日报】目录中，名字为【公司追踪日报：XXXX.XX.XX日】。同时自动去重合并保存到飞书云盘根目录的【公司档案】的对应公司的资料中。并呈现本次更新摘要。
${reportRequirements}
${libraryMergeBlock}
【消息提醒】：所有追踪公司无更新时需由飞书机器人发送“本日无更新”的消息。否则向用户发送日报飞书文档链接。每次完成报告后发送消息。`;
 const options = {companies:['后摩智能','光羽芯辰'],dimensions:['融资','技术路线'],sources:['全网','公司官网'],requirements:'保留来源'};
 const preview = {display:'时间范围'};
 assert.equal(briefingPrompt({...options,kind:'daily'},preview),daily);
 assert.equal(briefingPrompt({...options,kind:'weekly'},preview),daily.replaceAll('日报','周报').replace('本日无更新','本周无更新'));
 assert.match(briefingPrompt({...options,kind:'weekly',requirements:'保留日报记录'},preview),/【保留日报记录】/);
});

test('PRD9158 新默认任务使用当期标题和范围，既有显式提示词只替换时间范围',()=>{
 const date = new Date('2027-01-01T01:00:00Z');
 for (const [kind, range, title, noUpdates] of [
   ['daily','2026-12-31 00:00 至 2026-12-31 23:59（北京时间）','公司追踪日报：2027.01.01日','本日无更新'],
   ['weekly','2026-12-25 00:00 至 2026-12-31 23:59（北京时间）','公司追踪周报：2027.01.01日','本周无更新'],
 ]) {
   const current = briefingTask({...input,kind},date);
   assert.equal(current.direction,title);
   assert.ok(current.prompt.startsWith(`帮我统计【${range}】内,`));
   assert.ok(current.prompt.includes(`名字为【${title}】`));
   assert.ok(current.prompt.includes(`“${noUpdates}”`));
   assert.doesNotMatch(current.prompt,/XXXX|\{\{时间范围\}\}|【报告内容与出处】|条目级变更计划/);
   const native = briefingCloudPrompt(current,{});
   assert.ok(native.startsWith(current.prompt));
   assert.match(native,/条目级变更计划/);
   assert.match(native,/不要自行发送 IM/);
   assert.match(native,/禁止自行新建目录/);
   const explicit = '旧版自定义提示词：统计 {{时间范围}} 的动态，保留原文。';
   const custom = briefingTask({...input,kind,prompt:explicit},date);
   assert.equal(custom.briefing.prompt,explicit);
   assert.equal(custom.prompt,explicit.replace('{{时间范围}}',range));
 }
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
 host.sessionController.prompt=async r=>{host.emit(r.sessionId,'turn/start');const p=r.content[0].text;const {requestId,deliveryPath}=parseHandoff(p);assert.match(p,/时间范围/);assert.match(p,/本日无更新|本周无更新/);assert.doesNotMatch(p,/保存锁|只提交/);writeFileSync(deliveryPath,JSON.stringify({requestId,status:'published',folderToken:'Root123',reportFolderToken:p.includes('【日报】')?'Daily123':'Weekly123',url:'https://example.feishu.cn/docx/Report123',noUpdates:!updated,partial:false,...(updated?{libraryFolderToken:'Library123',manifestUrl:'https://example.feishu.cn/docx/Manifest123',companies:[{name:'后摩智能',url:'https://example.feishu.cn/docx/Company123',dimensions:['融资'],added:1,conflicts:0}]}:{}),...receiptExtras}));host.emit(r.sessionId,'turn/end',{kind:'completed'});};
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

test('最新PRD 日报/周报定时配置分别保存，启停互不影响，默认 Prompt 按当期解析',async()=>{
 const f=await setup();try{const schedules=f.service.briefingSchedules;
 await schedules.save({kind:'daily',time:'09:15',enabled:true,research:{companies:['后摩智能'],dimensions:['融资'],sources:['公司官网'],requirements:'日报要求'}});
 const dailyId=schedules.get().records.daily.id;
 await schedules.save({kind:'weekly',time:'10:30',weekday:5,enabled:true,research:{companies:['光羽芯辰'],dimensions:['技术'],sources:['芯东西'],requirements:'周报要求'}});
 assert.equal(schedules.get().records.daily.id,dailyId);assert.equal(schedules.get('daily').research.requirements,'日报要求');assert.equal(schedules.get('weekly').research.companies[0],'光羽芯辰');
 await schedules.save({kind:'weekly',time:'10:30',weekday:5,enabled:false,research:schedules.get('weekly').research});
 assert.equal(schedules.get('daily').enabled,true);assert.equal(f.records.size,1);
 const t=await schedules.trigger('daily');assert.ok(!t.prompt.includes('{{时间范围}}'));assert.match(t.prompt,/【日报要求】/);await until(()=>f.service.require(t.id).status==='ready');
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
  assert.deepEqual(await schedules.catchUpMissed(Date.parse('2026-11-03T16:00:00Z')),[]);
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

test('PRD1814 服务重启后补发定时日报的机器人消息',async()=>{const f=await setup();try{f.failNotice(true);const t=await f.service.createAuthorized(briefingTask(input),'scheduled-notification-retry',{scheduled:{kind:'daily',scheduledFor:'2026-11-04T01:00:00.000Z'}});await until(()=>f.service.require(t.id).status==='ready'&&f.service.require(t.id).notification?.status==='failed');f.failNotice(false);
 const retryAt=f.service.require(t.id).notification.retryAt;
 assert.ok(retryAt>Date.now());
 f.service.recover();
 await f.service.feishuRecovery.tick();
 assert.equal(f.messages.length,0,'重启不能跳过补发等待时间');
 f.service.feishuRecovery.now=()=>retryAt;
 await f.service.feishuRecovery.tick();
 await until(()=>f.service.require(t.id).notification?.status==='sent');assert.equal(f.messages.length,1);assert.equal(f.service.require(t.id).scheduled.kind,'daily');assert.equal(f.service.require(t.id).runs.length,1);}finally{await f.close();}});

test('已交付日报仅在正文说明搜索缺口，推送正常完成通知',async()=>{
 const f=await setup(true,{status:'partial',partial:undefined,gapReason:'search_failed'});
 try {
   const t=await f.service.createAuthorized(briefingTask(input));
   await until(()=>f.service.require(t.id).notification?.status==='sent');
   const message=f.messages[0].args.join(' ');
   assert.match(message,/日报已完成/);
   assert.doesNotMatch(message,/缺失|缺口|搜索失败/);
 } finally {await f.close();}
});

test('不合法的已发布回执不能绕过缺口校验并发送无更新通知',async()=>{const f=await setup(false,{noUpdates:true,partial:true});try{const t=await f.service.createAuthorized(briefingTask(input));await until(()=>f.service.require(t.id).status==='failed');assert.equal(f.messages.length,0);assert.match(f.service.require(t.id).error,/缺口/);}finally{await f.close();}});

test('飞书恢复授权后自动补发定时日报通知，不重做调研或重复推送',async()=>{
  const f=await setup();
  try {
    const s=f.service, send=s.binding.json;
    let blocked=true;
    s.binding.json=async(args,app)=>blocked && args[0]==='auth' ? {identities:{user:{available:false}}} : send(args,app);
    const t=await s.createAuthorized(briefingTask(input),'scheduled-auth-recovery',{scheduled:{kind:'daily',scheduledFor:new Date().toISOString()}});
    await until(()=>s.require(t.id).notification?.status==='failed');
    assert.equal(f.messages.length,0);
    blocked=false;
    await Promise.all([s.scheduledRecovery.tick(),s.scheduledRecovery.tick()]);
    await until(()=>s.require(t.id).notification?.status==='sent');
    await s.scheduledRecovery.tick();
    assert.equal(f.messages.length,1);
    assert.equal(s.require(t.id).runs.length,1);
  } finally {await f.close();}
});

test('PRD10568 飞书授权跨天恢复时跳过往期公司日报，保留当日日报和周报补发',async()=>{
 const activatedAt='2026-11-01T00:00:00Z';
 const plans=Object.fromEntries(['daily','weekly'].map(kind=>[kind,{kind,enabled:true,time:'09:00',weekday:1,activatedAt}]));
 const waiting={expired:{kind:'daily',activation:activatedAt,at:'2026-11-03T01:00:00Z'}};
 const schedules=new BriefingSchedules({store:{
  setting:key=>key==='briefing-schedule'?{plans}:waiting,request:()=>undefined,
 }});
 schedules.trigger=async(kind,{scheduledFor})=>[kind,new Date(scheduledFor).toISOString()];
 assert.deepEqual(await schedules.catchUpMissed(Date.parse('2026-11-04T01:30:00Z')),[
  ['daily','2026-11-04T01:00:00.000Z'],['weekly','2026-11-02T01:00:00.000Z'],
 ]);
});

test('日报正文已交付，缺少公司增量信息也通过平台验收',async()=>{
 const f=await setup(true,{companies:undefined,libraryFolderToken:undefined,manifestUrl:undefined});
 try {
   const t=await f.service.createAuthorized(briefingTask(input));
   await until(()=>f.service.require(t.id).status==='ready');
   assert.equal(f.service.require(t.id).publication.status,'published');
 } finally {await f.close();}
});

test('English report defaults persist across retries, language changes and scheduled dispatch', async () => {
  const f = await setup();
  try {
    // Inspect persisted work before the native agent runs.
    f.service.enqueue = () => {};
    const post = async (lang, key, body) => {
      const response = await fetch(f.url + '/api/briefings', {method:'POST', headers:{
        'Content-Type':'application/json', 'X-Workbench-Language':lang, 'Idempotency-Key':key,
      }, body:JSON.stringify(body)});
      assert.equal(response.status, 202);
      return response.json();
    };
    const research = {companies:['Acme'], dimensions:['技术路线'], sources:['全网'], requirements:'保留原文 {x}'};
    const task = await post('en', 'english', {kind:'daily',...research});
    assert.equal(task.reportLanguage, 'en');
    assert.match(task.prompt,/Write in English/);
    assert.match(task.prompt,/All websites/);
    assert.match(task.prompt,/Technology strategy/);
    assert.match(task.prompt,/保留原文 \{x\}/);
    assert.deepEqual(task.briefing.dimensions, ['技术路线']);
    assert.equal((await post('zh', 'english', {kind:'daily',...research})).prompt, task.prompt);
    const prompt = 'Use my own instructions. 请保留这些要求。';
    assert.equal((await post('en','custom',{kind:'weekly',...research,prompt})).prompt,prompt);

    const schedules = f.service.briefingSchedules;
    const plan = {kind:'daily',time:'08:30',enabled:true,research};
    await schedules.save(plan, 'en');
    await schedules.save({...plan,time:'10:00'}, 'zh');
    assert.equal(schedules.get('daily').reportLanguage,'en');
    assert.equal([...f.records.values()][0].title, 'Daily company report');
    const scheduled = await schedules.trigger('daily');
    assert.equal(scheduled.reportLanguage,'en');
    assert.match(scheduled.prompt, /Beijing time/);
    assert.equal(scheduled.briefing.requirements, research.requirements);
  } finally { await f.close(); }
});

test('授权恢复后只接纳同一账号首次自动发现的默认根目录，同一期日报只创建一次',async t=>{
  const f=await setup();t.after(()=>f.close());
  const {service}=f, schedules=service.briefingSchedules;
  const app={mode:'custom',profile:'default',appId:'cli_fixture',ownerOpenId:'ou_fixture'};
  const bound={openId:app.ownerOpenId,appId:app.appId};
  const root={rootName:service.feishuSettings().rootName,folderToken:'firstRoot'};
  const events=[];
  service.store.telemetry={dispatch:(key,state,reason)=>events.push([state,reason]),task(){},runtime(){},close(){}};
  service.binding.applicationSnapshot=()=>({...app});
  service.enqueue=()=>{};
  const plan={kind:'daily',time:'10:00',enabled:true,activatedAt:'2026-12-23T00:00:00Z',research:input};
  service.store.saveSetting('briefing-schedule',{plans:{daily:plan}});
  const scheduledFor=Date.now();
  const trigger=()=>schedules.trigger('daily',{scheduledFor});
  service.binding.requireBound=async()=>{throw Object.assign(Error('授权失效'),{status:428});};
  await assert.rejects(trigger,{status:428});
  service.binding.requireBound=async()=>bound;
  service.directories={findDefaultRoot:async()=>root};
  // Another job resolves the root before catch-up, as in the daily/weekly race.
  await service.discoverFeishuRoot(app,bound);
  assert.equal(service.feishuSettings().folderToken,'firstRoot');
  const [a,b]=await Promise.all([trigger(),trigger()]);
  assert.equal(a.id,b.id);
  assert.equal(a.feishuRoot.folderToken,'firstRoot');
  assert.equal((await trigger()).id,a.id);
  assert.deepEqual(events.at(-1),['started','default_discovered']);
  assert.deepEqual(service.store.setting('briefing-pending-authorization'),{});
});

test('授权恢复不得跨账号、手选根目录、已绑定的旧目录或暂停后的计划',async t=>{
  const f=await setup();t.after(()=>f.close());
  const {service}=f, schedules=service.briefingSchedules;
  const app={mode:'custom',profile:'default',appId:'cli_fixture',ownerOpenId:'ou_fixture'};
  const bound={openId:app.ownerOpenId,appId:app.appId};
  const states=[];
  service.store.telemetry={dispatch:(_key,state,reason)=>states.push([state,reason]),runtime(){},close(){}};
  service.binding.applicationSnapshot=()=>({...app});
  const plan={kind:'daily',time:'10:00',enabled:true,activatedAt:'2026-12-23T00:00:00Z',research:input};
  const savePlan=()=>service.store.saveSetting('briefing-schedule',{plans:{daily:plan}});
  savePlan();
  const trigger=()=>schedules.trigger('daily',{scheduledFor:'2026-12-25T02:00:00Z'});
  const blocked=async reason=>{
    await assert.rejects(trigger,{status:409});
    assert.deepEqual(states.at(-1),['conflict',reason]);
    assert.equal(service.store.request('briefing:daily:2026-12-25'),undefined);
  };
  service.binding.requireBound=async()=>{throw Object.assign(Error(),{status:428});};
  await assert.rejects(trigger,{status:428});
  app.ownerOpenId='ou_changed';
  await blocked('account_changed');
  app.ownerOpenId=bound.openId;
  service.setFeishuSettings({folderUrl:'https://example.feishu.cn/drive/folder/OtherRoot'});
  await blocked('root_unconfirmed');
  service.store.saveSetting('briefing-pending-authorization',{});
  await assert.rejects(trigger,{status:428});
  service.setFeishuSettings({folderUrl:'https://example.feishu.cn/drive/folder/AnotherRoot'});
  await blocked('root_changed');
  service.setFeishuSettings({folderUrl:'https://example.feishu.cn/drive/folder/OtherRoot'});
  service.binding.requireBound=async()=>{plan.enabled=false;savePlan();return bound;};
  await blocked('plan_changed');
});

test('PRD11607 启动只调研选中公司，分别补齐已启用计划且不重新注册、不覆盖原配置',async()=>{
  const f=await setup();try{
    const s=f.service.briefingSchedules,{kind,...original}=input;
    const research={...original,requirements:'仅统计已核验的融资'};
    await s.save({kind:'daily',time:'08:05',enabled:true,research:{...research,companies:['甲','乙']}});
    await s.save({kind:'weekly',time:'14:20',weekday:3,enabled:true,research:{...research,companies:['甲']}});
    const before=f.service.store.setting('briefing-schedule');
    const post=async(companies,key)=> (await fetch(f.url+'/api/industry/tasks',{method:'POST',
      headers:{'Content-Type':'application/json','Idempotency-Key':key,'X-Start-Briefing-Schedules':'true'},
      body:JSON.stringify({companies,dimensions:['技术路线'],sources:['全网'],requirements:'仅限本次'})})).json();
    const result=await post(['乙','丙','丙'],'batch');
    assert.deepEqual(result.industry.companies,['乙','丙']);
    assert.deepEqual(result.autoBriefings,{daily:'expanded',weekly:'expanded',added:{daily:1,weekly:2}});
    assert.equal((await post(['乙','丙','丙'],'batch')).autoBriefings,undefined);
    assert.deepEqual((await post(['丙'],'same')).autoBriefings,{daily:'unchanged',weekly:'unchanged'});
    const after=f.service.store.setting('briefing-schedule');
    for(const kind of ['daily','weekly']) {
      assert.deepEqual(after.plans[kind],{...before.plans[kind],research:{...research,companies:['甲','乙','丙']}});
    }
    assert.deepEqual(after.records,before.records);
    assert.equal(f.records.size,2);
    await s.stop('weekly');
    const stopped=s.get('weekly');
    await Promise.all([post(['丁'],'more-a'),post(['戊'],'more-b')]);
    assert.deepEqual(s.get('weekly'),stopped);
    assert.deepEqual(new Set(s.get('daily').research.companies),new Set(['甲','乙','丙','丁','戊']));
  }finally{await f.close();}
});

test('追踪计划超过容量时保留原计划，不截断公司名单',async()=>{
  const f=await setup();try{
    const s=f.service.briefingSchedules,{kind,...research}=input;
    const companies=Array.from({length:60},(_,i)=>'公司'+i);
    await s.save({kind:'daily',time:'09:30',enabled:true,research:{...research,companies}});
    const result=await s.enableDefaults({feishuRoot:f.service.feishuSettings(),feishuApp:{mode:'default'},industry:research});
    assert.deepEqual(result,{daily:'unconfirmed',weekly:'enabled'});
    assert.deepEqual(s.get('daily').research.companies,companies);
  }finally{await f.close();}
});
