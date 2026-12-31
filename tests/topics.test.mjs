import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { topicDailyPrompt, independentDailyPrompt, normalizeTopicPrompt } from '../server/topic-defaults.mjs';
import { topicTask, topicPrompt, rememberTopic, topicScope, topicDocumentKey, topicFolderKey, topicDailyDocumentKey, topicCards } from '../server/topics.mjs';
import { TopicSchedules, topicScheduleInput } from '../server/topic-schedules.mjs';
import { wholeDayTopicRange } from '../server/topic-window.mjs';
import { queuedSavePrompt } from '../server/queued-save-prompt.mjs';
import { mergeQueuedFacts } from '../server/queued-save-merge.mjs';
import { cloudPrompt } from '../server/cloud-research.mjs';
import { startTelemetry } from '../server/telemetry.mjs';
import { startRuntime } from '../server/runtime.mjs';
import { mockHost } from './fixtures/fake-native-host.mjs';
import { createSchema } from '../server/service.mjs';
import { reportRequirements } from './fixtures/prd-9159-prompts.mjs';
const id='11111111-1111-4111-8111-111111111111',input={question:'中国推理芯片的市场机会有哪些？',sources:['公司官网'],requirements:'给出来源'};
test('FR05 配置校验、可编辑 Prompt、日报完整自然日及互斥任务类型',()=>{
 assert.throws(()=>topicTask({...input,question:''}));assert.throws(()=>topicTask({...input,sources:[]}));
 const t=topicTask({...input,topicId:id,prompt:'自定义任务，请特别关注产品性能'},new Date('2026-11-15T01:00:00Z'));
 assert.equal(t.topic.window.start,'2026-11-13T16:00:00.000Z');assert.equal(t.topic.topicId,id);assert.equal(t.prompt,'自定义任务，请特别关注产品性能');
 assert.throws(()=>createSchema.parse({...t,industry:{companies:['A'],dimensions:['产品'],sources:['官网']}}));
 const p=cloudPrompt({...t,feishuApp:{},publication:{}},{deliveryPath:'/tmp/receipt',deliveryRequestId:id,writeClientPath:'/tmp/lock',writeConfigPath:'/tmp/config'});
 assert.match(p,/保存锁/);assert.match(p,/资料不足/);assert.match(p,/每期日报一个独立文档/);assert.doesNotMatch(p,/topicTotalUrl|增量合并/);assert.equal(t.topic.totalMergeRequired,undefined);assert.match(p,/不存本地正文/);
});
test('PRD9159 主题追踪与日报默认 Prompt 逐字展开引用，并代入配置或字段名',()=>{
 const research={question:'推理芯片',sources:['全网','公司官网'],requirements:'列出发布时间'};
 const total=`帮我对【推理芯片】在【全网、公司官网】进行调研，并满足【列出发布时间】，生成初始总报（每个信息条目带信息来源链接，链接紧随信息条目正文后）。并呈现本次更新摘要。\n${reportRequirements}`;
 const daily=range=>`帮我在【${range}】对【推理芯片】在【全网、公司官网】进行调研，并满足【列出发布时间】，生成调研报告（每个信息条目带信息来源链接，链接紧随信息条目正文后）。保存日报飞书文档到日报的【存储位置】。\n${reportRequirements}`;
 assert.equal(topicPrompt(research),total);
 assert.equal(topicTask(research).prompt,total);
 assert.equal(topicDailyPrompt(research),daily('调研时间范围'));
 const run=topicTask(research,'2026-12-01T02:00:00Z',{startDaysAgo:1,startTime:'18:30',endDaysAgo:0,endTime:'08:45'});
 assert.equal(run.prompt,daily('2026-11-30 18:30 至 2026-12-01 08:45（北京时间，结束时间不含）'));
 assert.equal(run.topic.prompt,undefined);
 assert.equal(run.topic.storageRoot,'主题追踪');
 assert.equal(run.topic.totalMergeRequired,undefined);
 const fields=text=>text.replace('【推理芯片】','【调研方向】').replace('【全网、公司官网】','【数据源】').replace('【列出发布时间】','【无】');
 for(const blank of ['', ' \n\t ']) {
  const empty={question:blank,sources:[],requirements:blank};
  assert.equal(topicPrompt(empty),fields(total));
  assert.equal(topicDailyPrompt(empty),fields(daily('调研时间范围')));
 }
 const runtimePrompt=cloudPrompt({...run,feishuApp:{},publication:{}},{deliveryPath:'/tmp/receipt',deliveryRequestId:id});
 assert.ok(runtimePrompt.startsWith(run.prompt));
 assert.doesNotMatch(runtimePrompt,/总报合并规则|topicTotalUrl/);
 assert.match(runtimePrompt,/每期日报一个独立文档/);
 assert.match(runtimePrompt,/不得创建、合并或修改初始总报/);
});

test('PRD5633 多日按北京时间自然日计算，不同报告日期即使开始日相同也各自保存',()=>{
 const v={...input,topicId:id};
 const root={rootName:'研究',folderToken:'Root'};
 const first={...topicTask(v,'2026-11-23T02:00:00Z',2),id:'first',createdAt:'2026-11-23T02:00:00Z',feishuRoot:root};
 const next={...topicTask(v,'2026-11-23T16:00:00Z',3),id:'next',createdAt:'2026-11-23T16:00:00Z',feishuRoot:root};
 assert.deepEqual(first.topic.window,{start:'2026-11-20T16:00:00.000Z',end:'2026-11-22T16:00:00.000Z',display:'2026-11-21 00:00 至 2026-11-22 23:59（北京时间）'});
 assert.equal(first.topic.window.start,next.topic.window.start);
 assert.equal(next.topic.window.end,'2026-11-23T16:00:00.000Z');
 assert.match(next.direction,/2026-11-21 至 2026-11-23$/);
 assert.notEqual(topicDailyDocumentKey(first),topicDailyDocumentKey(next));
 const single={...topicTask(v,'2026-11-23T02:00:00Z'),feishuRoot:root};
 assert.ok(topicDailyDocumentKey(single).endsWith(single.topic.window.start));
 assert.equal(topicDailyDocumentKey(first),topicDailyDocumentKey(single));
 const service={feishuSettings:()=>root,store:{list:()=>[next,first],setting:()=>null}};
 assert.deepEqual(topicCards(service,[])[0].dailyReports.map(t=>t.id),['next','first']);
 assert.match(next.prompt,/2026-11-21 00:00 至 2026-11-23 23:59/);
 assert.match(next.prompt,/每个信息条目带信息来源链接，链接紧随信息条目正文后/);
 const queued=queuedSavePrompt({...next,prompt:'比较进展并给出证据。'},{queuedSavePath:'/tmp/save',queuedSaveConfig:'/tmp/config'});
 assert.match(queued,/每个信息条目附可点击的原始来源链接/);
 assert.ok(queued.includes('UTC [2026-11-20T16:00:00.000Z, 2026-11-23T16:00:00.000Z)'));
 for(const days of [0,-1,1.5,'3'])assert.throws(()=>topicScheduleInput.parse({time:'10:00',lookbackDays:days,research:input}));
 assert.equal(topicScheduleInput.parse({time:'10:00',research:input}).lookbackDays,1);
});
test('PRD5821 分钟范围跨北京时间日期，报告期独立于截止日',()=>{
 const range={startDaysAgo:1,startTime:'18:30',endDaysAgo:0,endTime:'08:45'};
 const v={...input,topicId:id,prompt:'仅调查 {{时间范围}} 内新披露的信息。'};
 const now='2026-12-01T01:00:00Z', feishuRoot={rootName:'研究',folderToken:'Root'};
 const task={...topicTask(v,now,range),feishuRoot};
 const previous={...topicTask(v,'2026-11-30T01:00:00Z'),feishuRoot};
 assert.deepEqual(task.topic.window,{
  start:'2026-11-30T10:30:00.000Z',end:'2026-12-01T00:45:00.000Z',
  display:'2026-11-30 18:30 至 2026-12-01 08:45（北京时间，结束时间不含）',reportDate:'2026-11-30',
 });
 assert.match(task.prompt,/2026-11-30 18:30 至 2026-12-01 08:45/);
 assert.equal(topicDailyDocumentKey(task),topicDailyDocumentKey({...topicTask(v,now),feishuRoot}));
 assert.notEqual(topicDailyDocumentKey(task),topicDailyDocumentKey(previous));
 const base={time:'09:00',research:input};
 assert.doesNotThrow(()=>topicScheduleInput.parse({...base,range}));
 assert.throws(()=>topicScheduleInput.parse({...base,range:{...range,endTime:'09:01'}}),/不能晚于发送/);
 assert.throws(()=>topicScheduleInput.parse({...base,range:{...range,endDaysAgo:1,endTime:'18:30'}}),/必须早于结束/);
 assert.throws(()=>topicScheduleInput.parse({...base,range:{...range,startTime:'18:30:01'}}),/HH:mm/);
 const queued=queuedSavePrompt(task,{queuedSavePath:'/tmp/save',queuedSaveConfig:'/tmp/config'});
 assert.match(queued,/UTC \[2026-11-30T10:30:00.000Z, 2026-12-01T00:45:00.000Z\)/);
 assert.match(queued,/事实正文 \[来源名-YYYYMMDD\]\(原始URL\)/);
 assert.equal(normalizeTopicPrompt('自定义要求。每个信息条目附可点击的原始来源链接和信息日期。'),
  '自定义要求。每个信息条目附可点击的原始来源链接和信息日期，链接紧跟该条正文，放在同一段落或列表项内。');
});
test('PRD5821 平台保存专题总报时将链接写在事实正文后',async()=>{
 const url='https://example.com/source', known='https://publisher.test/release',values=new Map();
 let content='';
 await mergeQueuedFacts({
  documents:{read:async()=>({content,revision:1}),update:async(_app,_url,_revision,addition)=>{content+=addition;}},
  store:{setting:key=>values.get(key),saveSetting:(key,value)=>values.set(key,value)},
  task:{topic:{topicId:id}},url:'https://example.feishu.cn/docx/Total',check(){},
  facts:[{dimension:'产品',key:'新品发布',text:'公司发布新品。',date:'2026-11-24',sources:[url,known],
     sourceLabels:{[known]:{name:'发布方',date:'2026-11-23'}}}],
 });
 assert.ok(content.includes(`<p>公司发布新品。 <a href="${url}">example.com-20261124</a> <a href="${known}">发布方-20261123</a>（2026-11-24）</p>`));
});
test('FR05 专题交付保护目录和已有文档，保留部分成果',()=>{
 const values=new Map(),service={store:{setting:k=>values.get(k),saveSetting:(k,v)=>values.set(k,v)}};
 const task={...topicTask({...input,topicId:id}),feishuRoot:{rootName:'研究',folderToken:'Root'},feishuApp:{appId:'app'}};
 rememberTopic(service,task,{status:'publishing',topicRootFolderToken:'Topics',topicFolderToken:'Topic',reportFolderToken:'Topic',url:'https://example.feishu.cn/docx/First'});
 assert.equal(values.get(topicDocumentKey(task)).url,'https://example.feishu.cn/docx/First');
 assert.throws(()=>rememberTopic(service,task,{status:'published',reportFolderToken:'Other'}));
 assert.throws(()=>rememberTopic(service,task,{status:'published',topicRootFolderToken:'Topics',topicFolderToken:'Topic',reportFolderToken:'Topic',url:'https://example.feishu.cn/docx/Duplicate'}));
 assert.throws(()=>rememberTopic(service,task,{status:'published'}));
 assert.notEqual(topicScope(task.feishuRoot,{ownerOpenId:'a'}),topicScope(task.feishuRoot,{ownerOpenId:'b'}));
 assert.equal(values.get(topicFolderKey(task)).folderToken,'Topic');
});
test('FR05 每专题独立官方日报、幂等、重启补发及目录切换隔离',async()=>{
 const values=new Map(),requests=new Map(),created=[],records=new Map();let root={rootName:'研究',folderToken:'Root'};
 const service={store:{setting:k=>values.get(k),saveSetting:(k,v)=>values.set(k,v),request:k=>requests.get(k),runtimeLog(){}},feishuSettings:()=>root,binding:{applicationSnapshot:()=>({appId:'app'}),requireBound:async()=>({})},nativeSessions:{createHostSession:async()=>({sessionId:'session'}),bindSession:async()=>{}},briefingSchedules:{endpointFile:'/tmp/endpoint'},createAuthorized:async(t,key)=>{const task={...t,id:String(created.length)};created.push(task);requests.set(key,{task_id:task.id});return task;},require:id=>created.find(t=>t.id===id)};
 const host={sessionController:{resolveAgent:async()=>({agent:{session:{}}})},permissionPresets:{set(){}},schedule:{create:async(s,v)=>{const r={id:String(records.size),...v};records.set(r.id,r);return r;},delete:async({id})=>records.delete(id)}};
 const schedules=new TopicSchedules(service,host);
 await schedules.save(id,{time:'09:00',lookbackDays:3,enabled:true,research:{...input,requirements:'特别关注算力成本'}});
 assert.equal([...records.values()][0].daily.time_zone,'Asia/Shanghai');assert.match([...records.values()][0].prompt,/scope/);
 const scope=schedules.scope();const plan=values.get('topic-schedules')[scope+':'+id];plan.activatedAt='2026-11-13T00:00:00Z';
 await schedules.catchUpMissed(Date.parse('2026-11-15T02:00:00Z'));await schedules.catchUpMissed(Date.parse('2026-11-15T02:00:00Z'));
 assert.equal(created.length,1);assert.match(created[0].prompt,/2026-11-12 00:00 至 2026-11-15 00:00/);assert.equal(created[0].topic.topicId,id);assert.doesNotMatch(created[0].prompt,/【调研问题】【调研结论】【调研依据】/);assert.match(created[0].prompt,/特别关注算力成本/);assert.equal(schedules.get(id).research.prompt,undefined);
 assert.equal(schedules.get(id).lookbackDays,3);
 assert.deepEqual(schedules.get(id).range,wholeDayTopicRange(3));
 assert.equal(created[0].topic.window.start,'2026-11-11T16:00:00.000Z');
 assert.equal(created[0].topic.window.end,'2026-11-14T16:00:00.000Z');
 delete plan.lookbackDays;
 assert.equal(schedules.get(id).lookbackDays,1);
 assert.deepEqual(schedules.get(id).range,wholeDayTopicRange());
 const range={startDaysAgo:1,startTime:'18:30',endDaysAgo:0,endTime:'08:45'};
 await schedules.save(id,{time:'09:00',range,research:input});
 assert.deepEqual(schedules.get(id).range,range);
 assert.equal(schedules.get(id).research.prompt,undefined);
 await schedules.catchUpMissed(Date.parse('2026-11-16T02:00:00Z'));
 assert.equal(created[1].topic.window.start,'2026-11-15T10:30:00.000Z');
 assert.equal(created[1].topic.window.end,'2026-11-16T00:45:00.000Z');
 assert.equal(created[1].prompt,topicDailyPrompt(input,created[1].topic.window.display));
 assert.match(created[0].prompt,/特别关注算力成本/);
 const other='22222222-2222-4222-8222-222222222222';await schedules.save(other,{time:'10:00',enabled:true,research:{...input,question:'另一个专题'}});
 assert.equal(schedules.get(id).time,'09:00');assert.equal(schedules.get(other).time,'10:00');
 root={rootName:'其他目录',folderToken:'Other'};assert.equal(schedules.get(id).enabled,false);await assert.rejects(schedules.trigger(id,{scope}),/切换/);
});
test('PRD6834 停止每日追踪只删除指定的宿主计划，保留配置、报告及运行任务', async () => {
  const root={rootName:'研究',folderToken:'Root'},app={appId:'app',ownerOpenId:'owner'};
  const scope=topicScope(root,app),otherScope=topicScope(root,{...app,ownerOpenId:'other-owner'});
  const otherId='22222222-2222-4222-8222-222222222222';
  const range={startDaysAgo:3,startTime:'18:30',endDaysAgo:0,endTime:'08:45'};
  const stored={topicId:id,scope,time:'10:30',enabled:true,range,lookbackDays:3,activatedAt:'2026-11-01T00:00:00Z',
    research:{...input,prompt:'仅研究 {{时间范围}} 内的数据与证据。'},storage:{rootName:'专题追踪',flat:false},sessionId:'topic-session',record:{id:'topic-job'}};
  const key=scope+':'+id,otherKey=scope+':'+otherId,foreignKey=otherScope+':'+id;
  let plans={[key]:stored,[otherKey]:{topicId:otherId,scope,time:'09:00',enabled:true,record:{id:'other-job'}},
    [foreignKey]:{topicId:id,scope:otherScope,enabled:true,record:{id:'foreign-job'}}};
  const originalPlans=structuredClone(plans);
  const reports=[{id:'ready-total',status:'ready',publication:{url:'https://example.feishu.cn/docx/Total'}},
    {id:'running-daily',status:'running',publication:{status:'pending'}}];
  const originalReports=structuredClone(reports),calls=[];
  const service={feishuSettings:()=>root,binding:{applicationSnapshot:()=>app},store:{
    list:()=>reports,setting:k=>k==='topic-schedules'?plans:undefined,
    saveSetting(k,v){assert.equal(k,'topic-schedules');plans=v;},
  }};
  let fail=true;
  const schedule={async edit(selector,session){calls.push({selector,session});return fail?{code:'not_owner'}:{deleted:true};}};
  const schedules=new TopicSchedules(service,{schedule}),before=schedules.get(id);
  await assert.rejects(schedules.stop(id,otherScope),{status:409});
  assert.deepEqual(calls,[]);
  await assert.rejects(schedules.stop(id,scope),{status:503});
  assert.deepEqual(plans,originalPlans);
  fail=false;
  const stopped=await schedules.stop(id,scope);
  assert.equal(stopped.enabled,false);assert.equal(stopped.nextRunAt,null);assert.equal(stopped.record,undefined);
  assert.equal(stopped.time,before.time);assert.deepEqual(stopped.range,before.range);assert.deepEqual(stopped.research,before.research);
  const {record,...keep}=stored;
  assert.deepEqual(plans,{...originalPlans,[key]:{...keep,enabled:false,nextRunAt:null}});
  assert.deepEqual(await schedules.stop(id,scope),stopped);
  assert.deepEqual(calls,Array(2).fill({selector:{id:'topic-job',action:'delete'},session:'topic-session'}));
  await assert.rejects(schedules.trigger(id,{scope}),{status:409,message:'专题日报未启用'});
  await schedules.catchUpMissed(Date.parse('2026-11-15T05:00:00Z'));
  assert.deepEqual(reports,originalReports);
});

test('PRD6834 宿主删除进行期间切换飞书目录，不停止或返回新目录的同 ID 计划', async () => {
  let root={rootName:'研究',folderToken:'Root'};
  const oldScope=topicScope(root),newRoot={...root,folderToken:'NewRoot'},newScope=topicScope(newRoot);
  const key=oldScope+':'+id,newKey=newScope+':'+id;
  const foreignPlan={topicId:id,scope:newScope,time:'11:00',enabled:true,sessionId:'new-session',record:{id:'new-job'}};
  let plans={[key]:{topicId:id,scope:oldScope,time:'09:00',enabled:true,sessionId:'old-session',record:{id:'old-job'}},[newKey]:foreignPlan};
  const release=Promise.withResolvers(),started=Promise.withResolvers(),calls=[];
  const schedules=new TopicSchedules({feishuSettings:()=>root,store:{
    setting:k=>k==='topic-schedules'?plans:undefined,saveSetting(_k,v){plans=v;},
  }},{schedule:{async delete(target){calls.push(target);started.resolve();await release.promise;return {deleted:true};}}});
  const stopping=assert.rejects(schedules.stop(id,oldScope),{status:409});
  await started.promise;
  const queued=assert.rejects(schedules.stop(id,oldScope),{status:409});
  root=newRoot;
  release.resolve();
  await Promise.all([stopping,queued]);
  assert.deepEqual(calls,[{sessionId:'old-session',id:'old-job'}]);
  assert.equal(plans[key].enabled,false);
  assert.deepEqual(plans[newKey],foreignPlan);
  assert.equal(schedules.get(id).time,'11:00');assert.equal(schedules.get(id).enabled,true);
});

test('PRD6497 旧定时任务及补发沿用原专题和根目录，不改变报告期幂等键',async()=>{
 const values=new Map(),requests=new Map(),tasks=[];
 const root={rootName:'研究',folderToken:'Root'},feishuApp={appId:'app',ownerOpenId:'owner'};
 const service={store:{setting:k=>values.get(k),list:()=>tasks,request:k=>requests.get(k)},feishuSettings:()=>root,binding:{applicationSnapshot:()=>feishuApp},
  createAuthorized:async (input,key,metadata)=>{const task={...input,...metadata,id:'new-run',feishuRoot:root,feishuApp};tasks.push(task);requests.set(key,{task_id:task.id});return task;},require:id=>tasks.find(t=>t.id===id)};
 const schedules=new TopicSchedules(service,{}),scope=schedules.scope();
 const legacy={...topicTask({...input,topicId:id},undefined,undefined,{rootName:'专题调研',replay:true}),id:'old-run',feishuRoot:root,feishuApp};
 tasks.push(legacy);
 values.set(topicFolderKey(legacy),{rootFolderToken:'Root',topicsFolderToken:'Legacy',folderToken:'OldTopic',dailyFolderToken:'OldDaily'});
 values.set('topic-schedules',{[scope+':'+id]:{scope,topicId:id,enabled:true,time:'09:00',research:input,activatedAt:'2026-11-12T00:00:00Z'}});
 const date=Date.parse('2026-11-15T01:00:00Z');
 const run=await schedules.trigger(id,{scope,scheduledFor:date});
 assert.equal(run.topic.topicId,id);assert.equal(run.topic.storageRoot,'专题调研');assert.equal(run.prompt,topicDailyPrompt(input,run.topic.window.display));
 assert.equal(topicFolderKey(run),topicFolderKey(legacy));assert.equal((await schedules.trigger(id,{scope,scheduledFor:date})).id,run.id);assert.equal(tasks.length,2);
 assert.equal(run.scheduled.scheduledFor,'2026-11-15T01:00:00.000Z');
});

test('PRD9158 日报启动失败重试使用原调研 Prompt、原时段及原请求标识',async()=>{
 const values=new Map(),requests=new Map(),attempts=[];
 const root={rootName:'研究',folderToken:'Root'},feishuApp={appId:'app',ownerOpenId:'owner'};
 const service={store:{setting:key=>values.get(key),saveSetting:(key,value)=>values.set(key,value),request:key=>requests.get(key),runtimeLog(){}},
  feishuSettings:()=>root,binding:{applicationSnapshot:()=>feishuApp},
  async createAuthorized(task,key){
   attempts.push({task:structuredClone(task),key});
   if(attempts.length===1)throw new Error('temporary failure');
   requests.set(key,{task_id:'retried'});return {...task,id:'retried'};
  }};
 const schedules=new TopicSchedules(service,{}),scope=schedules.scope(),key=scope+':'+id;
 const plan={topicId:id,scope,enabled:true,time:'10:00',range:wholeDayTopicRange(),storage:{rootName:'专题追踪',flat:false},
  research:{...input,prompt:'只研究 {{时间范围}} 内的信息，保留原来的算力要求。'}};
 values.set('topic-schedules',{[key]:plan});
 const original=structuredClone(plan);
 assert.equal(schedules.get(id).research.prompt,undefined);
 assert.deepEqual(values.get('topic-schedules')[key],original);
 await assert.rejects(schedules.trigger(id,{scope,scheduledFor:Date.parse('2026-11-15T02:00:00Z')}),/temporary failure/);
 values.set('topic-schedules',{[key]:{...plan,research:input,range:wholeDayTopicRange(2)}});
 const retried=await schedules.retryFailure(scope,id,'2026-11-15');
 assert.equal(retried.id,'retried');
 assert.match(retried.prompt,/【给出来源】/);
 assert.doesNotMatch(retried.prompt,/保留原来的算力要求/);
 assert.doesNotMatch(retried.prompt,/\{\{时间范围\}\}/);
 assert.deepEqual(attempts[0],attempts[1]);
});

test('FR05 API 缓存隔离、历史导入与提交请求幂等',async()=>{
 const dir=mkdtempSync(resolve(tmpdir(),'topic-api-')),host=mockHost();
 const runtime=await startRuntime({port:0,dataDir:dir,env:{RESEARCH_MODE:'native'},host,binding:{requireBound:async()=>({openId:'ou_test'}),applicationSnapshot:()=>({}),close(){}},publicationRun:async(command,args)=>({stdout:JSON.stringify({ok:true,data:{files:args.includes('Root')?[{type:'folder',name:'专题调研库',token:'Topics'}]:[{type:'docx',name:'历史专题',url:'https://example.feishu.cn/docx/History',modified_time:'1794700000'}],has_more:false}})})});
 try{
  runtime.service.setFeishuSettings({folderUrl:'https://example.feishu.cn/drive/folder/Root'});
  const r=await fetch(runtime.url+'/api/topics?refresh=true');assert.equal(r.status,200);const list=await r.json();assert.equal(list.items[0].topic.question,'历史专题');assert.match(list.items[0].topic.topicId,/^[a-f0-9]{8}-0000-4000-8000-[a-f0-9]{12}$/);
  const request=(data=input,key='topic-test')=>fetch(runtime.url+'/api/topics',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify(data)});
  const first=await (await request()).json(),second=await (await request()).json();assert.equal(first.id,second.id);assert.ok(first.topic);
  assert.equal(first.prompt,topicPrompt(input));
  assert.equal((await request({...input,prompt:first.prompt})).status,409);
  const {service}=runtime;
  const priorPrompt='旧版默认任务 Prompt，应在升级后的同标识重放中保持不变。';
  const prior=await service.createAuthorized({...topicTask({...input,topicId:first.topic.topicId}),prompt:priorPrompt},'topic-prior-default');
  const originalRequest=service.store.request('topic-prior-default').input;
  const replay=await request(input,'topic-prior-default');assert.equal(replay.status,202);
  const replayed=await replay.json();assert.equal(replayed.id,prior.id);assert.equal(replayed.prompt,priorPrompt);
  assert.equal(service.store.request('topic-prior-default').input,originalRequest);
  assert.equal((await request({...input,requirements:'新的要求'},'topic-prior-default')).status,409);
  const custom=await (await request({...input,prompt:priorPrompt},'topic-prior-explicit')).json();
  assert.equal(custom.prompt,priorPrompt);
  assert.equal((await (await request({...input,prompt:priorPrompt},'topic-prior-explicit')).json()).id,custom.id);
  assert.equal((await request(input,'topic-prior-explicit')).status,409);
  assert.equal((await request({...input,prompt:topicPrompt(input)},'topic-prior-explicit')).status,409);
  runtime.service.setFeishuSettings({folderUrl:'https://example.feishu.cn/drive/folder/Else'});assert.equal((await (await fetch(runtime.url+'/api/topics')).json()).items.length,0);
 }finally{await runtime.close();rmSync(dir,{recursive:true,force:true});}
});
test('PRD6497 同名新旧专题在列表中独立，显式选择保留目录和 ID，旧请求支持幂等重放',async()=>{
 const dir=mkdtempSync(resolve(tmpdir(),'topic-root-paths-')),host=mockHost(),reads=[];
 const folder=(name,token)=>({type:'folder',name,token});
 const doc=(name,token)=>({type:'docx',name,token,url:'https://example.feishu.cn/docx/'+token});
 const files={Root:[folder('专题调研','Old'),folder('专题追踪','New'),folder('专题调研库','Flat')],Old:[folder(input.question,'OldTopic')],New:[folder(input.question,'NewTopic')],Flat:[doc('历史文档原始标题','FlatTotal')],
  OldTopic:[doc('旧总报原始标题','OldTotal'),folder('日报','OldDaily')],NewTopic:[doc(input.question+'专题追踪总报','NewTotal')]};
 const runtime=await startRuntime({port:0,dataDir:dir,env:{RESEARCH_MODE:'native'},host,binding:{requireBound:async()=>({openId:'ou_test'}),applicationSnapshot:()=>({}),close(){}},
  publicationRun:async(_command,args)=>{assert.ok(args.includes('list'));const parent=args[args.indexOf('--folder-token')+1];reads.push(parent);return {stdout:JSON.stringify({ok:true,data:{files:files[parent]??[],has_more:false}})};}});
 try{
  const {service}=runtime;
  service.setFeishuSettings({folderUrl:'https://example.feishu.cn/drive/folder/Root'});
  const prior=await service.createAuthorized(topicTask({...input,topicId:id},undefined,undefined,{rootName:'专题调研',replay:true}),'prior-request');
  service.store.saveSetting(topicFolderKey(prior),{rootFolderToken:'Root',topicsFolderToken:'Old',folderToken:'OldTopic',dailyFolderToken:'OldDaily',name:input.question});
  const read=async (suffix='')=>(await (await fetch(runtime.url+'/api/topics'+suffix)).json()).items;
  const groups=await read('?refresh=true'),old=groups.find(card=>card.topicPath.rootName==='专题调研'),newer=groups.find(card=>card.topicPath.rootName==='专题追踪'),flat=groups.find(card=>card.topicPath.rootName==='专题调研库');
  assert.equal(groups.length,3);assert.equal(old.topic.topicId,id);assert.notEqual(newer.topic.topicId,id);
  assert.deepEqual(old.topicPath,{rootName:'专题调研',folderName:input.question});assert.deepEqual(flat.topicPath,{rootName:'专题调研库'});
  assert.match(newer.totalReport.publication.url,/NewTotal$/);assert.match(flat.totalReport.publication.url,/FlatTotal$/);
  assert.ok(reads.includes('Old')&&reads.includes('New')&&reads.includes('Flat'));
  const post=(data,key)=>fetch(runtime.url+'/api/topics',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify(data)});
  assert.equal((await post(input,'ambiguous')).status,409);
  const replay=await post(input,'prior-request');assert.equal(replay.status,202);assert.equal((await replay.json()).id,prior.id);
  assert.equal((await post({...input,topicId:newer.topic.topicId},'prior-request')).status,409);
  const {publicationCacheKey}=await import('../server/cloud-publications.mjs');
  const feishuRoot=service.feishuSettings(),feishuApp=service.binding.applicationSnapshot();
  const cacheKey=publicationCacheKey(feishuRoot,feishuApp,'topic'),cache=service.store.setting(cacheKey);
  const flatKey=topicFolderKey({...flat,feishuRoot,feishuApp}),flatPlacement=service.store.setting(flatKey);
  service.store.deleteSetting(flatKey);
  service.store.saveSetting(cacheKey,{...cache,items:cache.items.map(item=>item.topic.topicId===flat.topic.topicId?{...item,topicPath:undefined}:item)});
  assert.equal((await read()).find(card=>card.topic.topicId===flat.topic.topicId).topicPath,undefined);
  const unsafe=await post({...input,question:flat.topic.question,topicId:flat.topic.topicId},'cached-flat');assert.equal(unsafe.status,409);assert.match((await unsafe.json()).error,/核对原目录/);
  await assert.rejects(service.topicSchedules.save(flat.topic.topicId,{time:'09:00',research:{...input,question:flat.topic.question}}),/核对原目录/);
  service.store.saveSetting(cacheKey,cache);service.store.saveSetting(flatKey,flatPlacement);
  for(const [key,card] of [['continue-old',old],['continue-new',newer],['continue-flat',flat]]){
   const {question,topicId}=card.topic;
   const response=await post({...input,question,topicId},key),submitted=await response.json();
   assert.equal(response.status,202,JSON.stringify(submitted));assert.equal(submitted.topic.topicId,topicId);assert.equal(submitted.topic.storageRoot,card.topicPath.rootName);
  }
  const create=await post({...input,question:'独立新专题'},'new-topic');assert.equal(create.status,202);assert.equal((await create.json()).topic.storageRoot,'主题追踪');
  const cached=await read();assert.deepEqual(cached.find(card=>card.topic.topicId===id).topicPath,old.topicPath);
 }finally{await runtime.close();rmSync(dir,{recursive:true,force:true});}
});

test('PRD7974 新专题仅创建一份北京时间 10:00 日报，重放和已有计划不被改写',async()=>{
  const dir=mkdtempSync(resolve(tmpdir(),'topic-default-daily-')),host=mockHost({noReport:true});
  const creates=[], edits=[];
  host.schedule={async create(request){creates.push(request);return {...request,id:'daily-'+creates.length};},async edit(request){edits.push(request);return {id:request.id};}};
  const runtime=await startRuntime({port:0,dataDir:dir,env:{RESEARCH_MODE:'native'},host,binding:{requireBound:async()=>({openId:'ou_test'}),applicationSnapshot:()=>({mode:'default'}),close(){}}});
  try{
    const {service}=runtime;
    service.setFeishuSettings({folderUrl:'https://example.feishu.cn/drive/folder/Root'});
    const post=(data,key,optIn=true)=>fetch(runtime.url+'/api/topics',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key,...(optIn?{'X-Start-Topic-Daily':'true'}:{})},body:JSON.stringify(data)});
    const payload={...input,sources:[' 官网 ','官网','行业公告'],requirements:' 附原始出处 ',prompt:'人工编辑的总报专用指令，不是周期配置。'};
    const legacy={...payload,question:'旧调用不启用计划'};
    assert.equal((await (await post(legacy,'legacy',false)).json()).autoDaily,undefined);
    assert.equal((await (await post(legacy,'legacy')).json()).autoDaily,undefined);
    assert.equal(creates.length,0);
    const replies=await Promise.all([post(payload,'same-key'),post(payload,'same-key')]);
    assert.deepEqual(replies.map(r=>r.status),[202,202]);
    const [first,replay]=await Promise.all(replies.map(r=>r.json()));
    assert.equal(first.id,replay.id);
    assert.deepEqual(first.autoDaily,{status:'enabled',time:'10:00'});
    assert.deepEqual(replay.autoDaily,first.autoDaily);
    assert.equal(creates.length,1);
    assert.deepEqual(creates[0].timing,{kind:'daily',daily:{time:'10:00:00',time_zone:'Asia/Shanghai'}});
    assert.match(creates[0].prompt,new RegExp('/api/topics/trigger/'+first.topic.topicId));
    assert.equal(first.topic.prompt,payload.prompt);
    const get=async topicId=>(await (await fetch(runtime.url+'/api/topics/'+topicId+'/schedule')).json());
    const plan=await get(first.topic.topicId);
    assert.equal(plan.enabled,true);
    assert.deepEqual(plan.range,wholeDayTopicRange());
    assert.deepEqual(plan.research,{question:input.question,sources:['官网','行业公告'],requirements:'附原始出处'});
    assert.equal(new Date(plan.nextRunAt).getUTCHours(),2);
    const daily=await service.topicSchedules.trigger(first.topic.topicId,{scheduledFor:Date.parse('2026-12-08T02:00:00Z')});
    assert.equal(daily.topic.window.start,'2026-12-06T16:00:00.000Z');
    assert.equal(daily.topic.window.end,'2026-12-07T16:00:00.000Z');
    assert.match(daily.prompt,/附原始出处/);
    assert.doesNotMatch(daily.prompt,/总报专用指令/);
    assert.equal((await post({...payload,requirements:'不同请求'},'same-key')).status,409);
    const existing=await post(payload,'different-key');
    assert.equal(existing.status,202);assert.equal((await existing.json()).topic.topicId,first.topic.topicId);
    assert.equal(creates.length,1);assert.equal(edits.length,0);
    await service.topicSchedules.save(first.topic.topicId,{time:'11:15',research:input});
    const custom=await get(first.topic.topicId);
    assert.equal(custom.time,'11:15');
    assert.equal((await post({...payload,topicId:first.topic.topicId},'continue-custom')).status,202);
    assert.deepEqual(await get(first.topic.topicId),custom);
    await service.topicSchedules.stop(first.topic.topicId,plan.scope);
    const stopped=await get(first.topic.topicId);
    assert.equal(stopped.enabled,false);
    assert.equal((await (await post(payload,'same-key')).json()).autoDaily,undefined);
    assert.equal((await post(payload,'continue-stopped')).status,202);
    assert.deepEqual(await get(first.topic.topicId),stopped);
    assert.equal(creates.length,1);
    assert.deepEqual(edits.map(call=>call.action),['update','delete']);
    const unscheduled=await service.createAuthorized(topicTask({...input,question:'已存在但未配置日报'}));
    assert.equal((await post({...input,question:unscheduled.topic.question},'existing-no-plan')).status,202);
    const manual=await get(unscheduled.topic.topicId);
    assert.equal(manual.enabled,false);assert.equal(manual.time,'10:00');
    assert.equal(creates.length,1);
  }finally{await runtime.close();rmSync(dir,{recursive:true,force:true});}
});

test('PRD7974 只读确认默认根目录，不启用尚未同步的已有飞书专题',async()=>{
  const dir=mkdtempSync(resolve(tmpdir(),'topic-default-daily-discovery-')),host=mockHost({noReport:true});
  let discoveries=0,creates=0;
  host.schedule={async create(_session,plan){creates++;return {...plan,id:'discovered-daily'};}};
  const question='云端已经存在的专题';
  const contents={Root:[{type:'folder',token:'Topics',name:'专题追踪'}],Topics:[{type:'folder',token:'ExistingTopic',name:question}],ExistingTopic:[]};
  const binding={requireBound:async()=>({openId:'ou_test',appId:'cli_test'}),applicationSnapshot:()=>({mode:'default'}),close(){}};
  const directories={async findDefaultRoot(){discoveries++;return {rootName:'信息追踪平台',folderToken:'Root'};}};
  const runtime=await startRuntime({port:0,dataDir:dir,env:{RESEARCH_MODE:'native'},host,binding,directories,
    publicationRun:async(_command,args)=>({stdout:JSON.stringify({ok:true,data:{files:contents[args[args.indexOf('--folder-token')+1]]??[],has_more:false}})})});
  try{
    const {service}=runtime;
    assert.equal(service.feishuSettings().folderToken,undefined);
    const post=(payload,key)=>fetch(runtime.url+'/api/topics',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key,'X-Start-Topic-Daily':'true'},body:JSON.stringify(payload)});
    const existing=await post({...input,question},'found-in-drive');assert.equal(existing.status,202);
    const known=await existing.json();assert.equal(known.autoDaily,undefined);
    assert.equal(service.feishuSettings().folderToken,'Root');
    assert.equal(service.topicSchedules.get(known.topic.topicId).enabled,false);
    assert.equal(creates,0);
    const response=await post({...input,question:'新的专题方向'},'new-in-discovered-root');assert.equal(response.status,202);
    assert.deepEqual((await response.json()).autoDaily,{status:'enabled',time:'10:00'});
    assert.equal(discoveries,1);assert.equal(creates,1);
  }finally{await runtime.close();rmSync(dir,{recursive:true,force:true});}
});

test('PRD7974 启用过程中切换根目录不在新目录启用或报告成功',async()=>{
  const dir=mkdtempSync(resolve(tmpdir(),'topic-default-daily-scope-')),host=mockHost({noReport:true});
  const started=Promise.withResolvers(), release=Promise.withResolvers(),edits=[];
  host.schedule={async create(){started.resolve();await release.promise;return {id:'old-root-daily'};},async edit(request){edits.push(request);return {deleted:true};}};
  const runtime=await startRuntime({port:0,dataDir:dir,env:{RESEARCH_MODE:'native'},host,binding:{requireBound:async()=>({openId:'ou_test'}),applicationSnapshot:()=>({mode:'default'}),close(){}}});
  try{
    const {service}=runtime;
    service.setFeishuSettings({folderUrl:'https://example.feishu.cn/drive/folder/Root'});
    const oldScope=service.topicSchedules.scope();
    const pending=fetch(runtime.url+'/api/topics',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':'root-switch','X-Start-Topic-Daily':'true'},body:JSON.stringify(input)});
    await started.promise;
    service.setFeishuSettings({folderUrl:'https://example.feishu.cn/drive/folder/NextRoot'});
    release.resolve();
    const response=await pending;assert.equal(response.status,202);
    const task=await response.json();
    assert.deepEqual(task.autoDaily,{status:'unconfirmed',time:'10:00'});
    assert.deepEqual(edits,[{id:'old-root-daily',action:'delete'}]);
    assert.equal(service.topicSchedules.all()[oldScope+':'+task.topic.topicId].enabled,false);
    assert.equal(service.topicSchedules.get(task.topic.topicId).enabled,false);
  }finally{release.resolve();await runtime.close();rmSync(dir,{recursive:true,force:true});}
});

for (const failure of ['missing host', 'unconfirmed host save', 'unresolved root']) test(`PRD7974 部分成功保留调研并且重放不再尝试启用：${failure}`,async()=>{
  const dir=mkdtempSync(resolve(tmpdir(),'topic-default-daily-partial-')),host=mockHost({noReport:true});
  let creates=0;
  if(failure!=='missing host')host.schedule={async create(){creates++;return {};}};
  const runtime=await startRuntime({port:0,dataDir:dir,env:{RESEARCH_MODE:'native'},host,binding:{requireBound:async()=>({openId:'ou_test'}),applicationSnapshot:()=>({mode:'default'}),close(){}}});
  try{
    if(failure!=='unresolved root')runtime.service.setFeishuSettings({folderUrl:'https://example.feishu.cn/drive/folder/Root'});
    const post=()=>fetch(runtime.url+'/api/topics',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':'partial','X-Start-Topic-Daily':'true'},body:JSON.stringify(input)});
    const response=await post();assert.equal(response.status,202);
    const first=await response.json();
    assert.deepEqual(first.autoDaily,{status:failure==='unresolved root'?'waiting_root':'unconfirmed',time:'10:00'});
    assert.equal(runtime.service.require(first.id).topic.topicId,first.topic.topicId);
    assert.equal(runtime.service.topicSchedules.get(first.topic.topicId).enabled,false);
    host.schedule={async create(){creates++;return {id:'newly-available'};}};
    const replay=await post();assert.equal(replay.status,202);
    const prior=await replay.json();assert.equal(prior.id,first.id);assert.deepEqual(prior.autoDaily,first.autoDaily);
    assert.equal(creates,failure==='unconfirmed host save'?1:0);
  }finally{await runtime.close();rmSync(dir,{recursive:true,force:true});}
});

test('FR05 专题日报消息包含问题，通知幂等且失败保留报告',async()=>{
 const {BriefingNotifications}=await import('../server/briefing-notifications.mjs');
 const task={id,status:'ready',topic:{question:input.question,window:{display:'昨天'}},feishuApp:{appId:'cli_test',ownerOpenId:'ou_test'},notificationRecipient:'ou_test',publication:{status:'published',url:'https://example.feishu.cn/docx/Topic',noUpdates:true}};
 const sends=[];const service={require:()=>task,save(){},store:{runtimeLog(){}},binding:{applicationSnapshot:()=>({...task.feishuApp}),json:async(args)=>{
 if(args[0]==='auth')return {appId:'cli_test',identities:{user:{available:true,verified:true,openId:'ou_test'},bot:{available:true,verified:true}}};sends.push(args);return {ok:true};}}};
 const notifications=new BriefingNotifications(service);await Promise.all([notifications.send(id),notifications.send(id)]);await notifications.send(id);
 assert.equal(sends.length,1);assert.equal(task.notification.status,'sent');assert.match(sends[0][sends[0].indexOf('--text')+1],/中国推理芯片.*\n本日无更新/);
});
test('PRD468 总报与两期日报分别保存，重试复用本期且拒绝覆盖',()=>{
 const values=new Map(),tasks=[],service={store:{setting:k=>values.get(k),saveSetting:(k,v)=>values.set(k,v),list:()=>tasks}};
 const base={feishuRoot:{rootName:'研究',folderToken:'Root'},feishuApp:{appId:'App'}},receipt={status:'published',folderToken:'Root',topicRootFolderToken:'Topics',topicFolderToken:'Topic',topicDailyFolderToken:'Daily',topicTotalUrl:'https://example.feishu.cn/docx/Total'};
 const total={...topicTask({...input,topicId:id}),...base,id:'total',publication:{url:'https://example.feishu.cn/docx/Total'}};
 rememberTopic(service,total,{...receipt,reportFolderToken:'Topic',url:total.publication.url});tasks.push(total);
 const day1={...topicTask({...input,topicId:id},new Date('2026-11-15T01:00:00Z')),...base,id:'day1',publication:{url:'https://example.feishu.cn/docx/Day1'}};
 const day2={...topicTask({...input,topicId:id},new Date('2026-11-16T01:00:00Z')),...base,id:'day2',publication:{url:'https://example.feishu.cn/docx/Day2'}};
 rememberTopic(service,day1,{...receipt,reportFolderToken:'Daily',url:day1.publication.url});tasks.push(day1);
 rememberTopic(service,day2,{...receipt,reportFolderToken:'Daily',url:day2.publication.url});tasks.push(day2);
 assert.equal(values.get(topicDocumentKey(total)).url,total.publication.url);assert.equal(values.get(topicDailyDocumentKey(day1)).url,day1.publication.url);
 assert.throws(()=>rememberTopic(service,day2,{...receipt,reportFolderToken:'Daily',url:total.publication.url}));
 assert.throws(()=>rememberTopic(service,day2,{...receipt,reportFolderToken:'Topic',url:day2.publication.url}));
 rememberTopic(service,day2,{...receipt,reportFolderToken:'Daily',url:day2.publication.url});
 service.feishuSettings=()=>base.feishuRoot;service.binding={applicationSnapshot:()=>base.feishuApp};for(const t of tasks)t.createdAt='2026-11-15T00:00:00Z';
 const cards=topicCards(service,[]);assert.equal(cards.length,1);assert.equal(cards[0].totalReport.id,'total');assert.deepEqual(cards[0].dailyReports.map(t=>t.id),['day2','day1']);
});
test('PRD468 读取层级目录导入总报与所有日报，不将日报覆盖总报链接',async()=>{
 const {cloudPublications}=await import('../server/cloud-publications.mjs');
 const values=new Map(),files={Root:[{type:'folder',name:'专题调研',token:'Topics'}],Topics:[{type:'folder',name:'测试专题',token:'Topic'}],Topic:[{type:'docx',name:'总报',url:'https://example.feishu.cn/docx/Total'},{type:'folder',name:'日报',token:'Daily'}],Daily:[{type:'docx',name:'专题日报 · 测试专题 · 2026-11-14',url:'https://example.feishu.cn/docx/Day1'},{type:'docx',name:'专题日报 · 测试专题 · 2026-11-15',url:'https://example.feishu.cn/docx/Day2'}]};
 const service={cloudOnly:true,feishuSettings:()=>({rootName:'研究',folderToken:'Root'}),binding:{applicationSnapshot:()=>({})},store:{list:()=>[],setting:k=>values.get(k),saveSetting:(k,v)=>values.set(k,v)}};
 const result=await cloudPublications(service,'topic',{refresh:true,run:async(c,args)=>({stdout:JSON.stringify({ok:true,data:{files:files[args[args.indexOf('--folder-token')+1]]??[],has_more:false}})})});
 const groups=topicCards(service,result.items);assert.equal(groups.length,1);assert.equal(groups[0].totalReport.publication.url,'https://example.feishu.cn/docx/Total');assert.equal(groups[0].dailyReports.length,2);
 assert.equal(groups[0].dailyReports[0].publication.url,'https://example.feishu.cn/docx/Day2');
 assert.equal(values.get(topicDocumentKey({...groups[0],feishuRoot:service.feishuSettings(),feishuApp:{}})).url,'https://example.feishu.cn/docx/Total');
 files.Topics.push({type:'folder',name:'汇总日报',token:'Digest'});
 const digest = { date:'2026-11-15', url:'https://example.feishu.cn/docx/Digest15' };
 files.Digest = [{type:'docx',name:'汇总日报 · 2026-11-14',url:'https://example.feishu.cn/docx/Digest14'},
   {type:'docx',name:'汇总日报 · '+digest.date,url:digest.url}];
 files.Daily.push({type:'docx',name:'专题日报 · 2026-10-01 专题 · 2026-11-14 至 2026-11-16',url:'https://example.feishu.cn/docx/Day3'});
 const updated=await cloudPublications(service,'topic',{refresh:true,run:async(_command,args)=>({stdout:JSON.stringify({ok:true,data:{files:files[args[args.indexOf('--folder-token')+1]]??[],has_more:false}})})});
 assert.deepEqual(updated.digest, digest);
 assert.deepEqual((await cloudPublications(service, 'topic')).digest, digest);
 assert.equal(topicCards(service, updated.items).length, 1);
 const reports=topicCards(service,updated.items)[0].dailyReports;
 assert.equal(reports.length,3);
 assert.deepEqual(reports[0].topic.window,{start:'2026-11-13T16:00:00.000Z',end:'2026-11-16T16:00:00.000Z',display:'2026-11-14 至 2026-11-16'});
 assert.equal(reports[0].publication.url,'https://example.feishu.cn/docx/Day3');
 const minute=topicTask({...input,topicId:id},'2026-11-18T01:00:00Z',{startDaysAgo:1,startTime:'18:30',endDaysAgo:0,endTime:'08:45'});
 files.Daily.push({type:'docx',name:minute.direction,url:'https://example.feishu.cn/docx/Minute'});
 const precise=await cloudPublications(service,'topic',{refresh:true,run:async(_command,args)=>({stdout:JSON.stringify({ok:true,data:{files:files[args[args.indexOf('--folder-token')+1]]??[],has_more:false}})})});
 const imported=topicCards(service,precise.items)[0].dailyReports[0];
 assert.deepEqual(imported.topic.window,minute.topic.window);
 assert.equal(imported.publication.url,'https://example.feishu.cn/docx/Minute');
});
test('汇总目录不把普通文档导入为专题，并且不会展示有歧义的汇总', async () => {
  const {cloudPublications}=await import('../server/cloud-publications.mjs');
  const values=new Map(), root={rootName:'研究',folderToken:'Root'};
  const app={appId:'cli_test',ownerOpenId:'ou_test'};
  const files={Root:[{type:'folder',name:'专题调研',token:'Topics'}],Topics:[{type:'shortcut',name:'汇总日报',
    shortcut_info:{target_type:'folder',target_token:'Archive'}}],Archive:[{type:'docx',name:'整理说明',url:'https://example.feishu.cn/docx/Notes'},
    {type:'folder',name:'备份',token:'Backup'}]};
  const service={cloudOnly:true,feishuSettings:()=>root,binding:{applicationSnapshot:()=>app},
    store:{list:()=>[],setting:k=>values.get(k),saveSetting:(k,v)=>values.set(k,v)}};
  const read=()=>cloudPublications(service,'topic',{refresh:true,run:async(_command,args)=>({stdout:JSON.stringify({ok:true,
    data:{files:files[args[args.indexOf('--folder-token')+1]]??[],has_more:false}})})});
  assert.deepEqual((await read()).items,[]);
  assert.ok(![...values.keys()].some(key=>key.startsWith('topic-folder-v2:')));
  files.Archive.push({type:'docx',name:'汇总日报 · 2026-11-14',url:'https://example.feishu.cn/docx/Previous'},
    {type:'docx',name:'汇总日报 · 2026-11-15',url:'https://example.feishu.cn/docx/Current'},
    {type:'shortcut',name:'汇总日报 · 2026-11-15',shortcut_info:{target_type:'docx'}});
  assert.deepEqual((await read()).digest,{date:'2026-11-14',url:'https://example.feishu.cn/docx/Previous'});
  files.Archive.push({type:'folder',name:'日报',token:'LegacyDaily'});
  const mixed=await read();
  assert.equal(mixed.digest,null);
  assert.deepEqual(mixed.items,[]);
  files.Archive=[{type:'docx',name:'汇总日报专题调研总报',url:'https://example.feishu.cn/docx/LegacyTotal'},
    {type:'folder',name:'日报',token:'LegacyDaily'}];
  assert.equal((await read()).items[0].publication.url,'https://example.feishu.cn/docx/LegacyTotal');
});

test('PRD468 旧版日报作为总报保留，新总报可复用其链接',()=>{
 const old={id:'old',topic:{topicId:id,window:{start:'2026-11-01T16:00:00.000Z'}},feishuRoot:{rootName:'研究',folderToken:'Root'},feishuApp:{},publication:{url:'https://example.feishu.cn/docx/Legacy'}};
 const values=new Map(),service={store:{list:()=>[old],setting:k=>values.get(k),saveSetting:(k,v)=>values.set(k,v)}};
 const current={...topicTask({...input,topicId:id}),id:'new',feishuRoot:old.feishuRoot,feishuApp:{}};
 values.set(topicDocumentKey(current),{url:old.publication.url});
 assert.doesNotThrow(()=>rememberTopic(service,current,{status:'published',reportFolderToken:'Topic',topicFolderToken:'Topic',topicRootFolderToken:'Topics',url:old.publication.url}));
});
test('专题日报使用新版官方 Schedule 请求，更新失败保留原任务且不再返回500',async()=>{
 const values=new Map(),records=new Map(),calls=[];let rejectSave=false;
 const service={store:{setting:k=>values.get(k),saveSetting:(k,v)=>values.set(k,v),runtimeLog(){}},feishuSettings:()=>({rootName:'研究',folderToken:'Root'}),binding:{applicationSnapshot:()=>({}),requireBound:async()=>({})},nativeSessions:{createHostSession:async()=>({sessionId:'session-real'}),bindSession:async()=>{}},briefingSchedules:{endpointFile:'/tmp/endpoint'}};
 const host={sessionController:{resolveAgent:async()=>({agent:{session:{}}})},permissionPresets:{set(){}},schedule:{
  async create(request,actor){assert.equal(typeof request,'object');assert.equal(actor,'session-real');assert.deepEqual(request.target,{kind:'session',sessionId:'session-real'});assert.deepEqual(request.timing,{kind:'daily',daily:{time:'10:10:00',time_zone:'Asia/Shanghai'}});assert.ok(request.title.length<=120);const record={id:'official-task',...request};records.set(record.id,record);calls.push('create');return record;},
  async edit(request,actor){assert.equal(actor,'session-real');calls.push(request.action);if(rejectSave)throw new TypeError('host private details');const record={id:request.id,...request.patch};records.set(record.id,record);return record;}
 }};
 const plans=new TopicSchedules(service,host);
 const first=await plans.save(id,{time:'10:10',research:{...input,question:'很长的专题'.repeat(35)}});
 assert.equal(first.enabled,true);assert.equal(first.time,'10:10');assert.deepEqual(calls,['create']);
 rejectSave=true;await assert.rejects(plans.save(id,{time:'11:00',research:input}),e=>e.status===503&&!e.message.includes('private'));
 assert.equal(plans.get(id).time,'10:10');assert.equal(plans.get(id).enabled,true);assert.equal(plans.get(id).record.id,'official-task');
 rejectSave=false;await plans.save(id,{time:'11:00',research:input});assert.deepEqual(calls,['create','update','update']);assert.equal(plans.get(id).time,'11:00');assert.equal(records.size,1);
});

test('PRD10545 日报独立交付，兼容旧版回执且禁止覆盖初始总报',()=>{
 const values=new Map(),tasks=[],service={store:{list:()=>tasks,setting:k=>values.get(k),saveSetting:(k,v)=>values.set(k,v)},feishuSettings:()=>({rootName:'研究',folderToken:'Root'}),binding:{applicationSnapshot:()=>({})}};
 const task={...topicTask({...input,topicId:id},'2026-11-16T01:00:00Z'),id:'daily-first',createdAt:'2026-11-16T01:00:00Z',status:'ready',nativeSessionId:'session-daily',feishuRoot:service.feishuSettings(),feishuApp:{}};
 const receipt={status:'published',topicRootFolderToken:'Topics',topicFolderToken:'Topic',topicDailyFolderToken:'Daily',reportFolderToken:'Daily',url:'https://example.feishu.cn/docx/Day'};
 rememberTopic(service,task,receipt);
 assert.equal(values.get(topicDailyDocumentKey(task)).url,receipt.url);
 assert.equal(values.has(topicDocumentKey(task)),false);
 task.topic.totalMergeRequired=true; // A stored task may receive a late legacy receipt.
 assert.throws(()=>rememberTopic(service,task,{...receipt,topicTotalUrl:receipt.url}),/分别保存/);
 const totalUrl='https://example.feishu.cn/docx/Total';
 rememberTopic(service,task,{...receipt,status:'publishing',topicTotalUrl:totalUrl});
 assert.equal(values.get(topicDocumentKey(task)).url,totalUrl);assert.equal(values.get(topicDailyDocumentKey(task)).url,receipt.url);
 rememberTopic(service,task,{...receipt,status:'failed',topicTotalUrl:totalUrl,error:'总报读回失败'});
 assert.equal(values.get(topicDocumentKey(task)).url,totalUrl);
 assert.throws(()=>rememberTopic(service,task,{...receipt,topicTotalUrl:'https://example.feishu.cn/docx/NewTotal'}),/复用已有/);
 assert.equal(values.get(topicDocumentKey(task)).url,totalUrl);
 rememberTopic(service,task,{...receipt,topicTotalUrl:totalUrl});task.publication={...receipt,topicTotalUrl:totalUrl};tasks.push(task);
 const card=topicCards(service,[])[0];assert.equal(card.totalReport.publication.url,totalUrl);assert.equal(card.totalReport.nativeSessionId,'session-daily');assert.equal(card.totalReport.topic.window,undefined);assert.equal(card.dailyReports.length,1);assert.notEqual(card.dailyReports[0].publication.url,card.totalReport.publication.url);
 const next={...task,...topicTask({...input,topicId:id},'2026-11-17T01:00:00Z'),id:'daily-next'};
 assert.throws(()=>rememberTopic(service,next,{...receipt,url:totalUrl,topicTotalUrl:totalUrl}),/分别保存/);
});
test('PRD10545 自定义要求保留，不再注入总报合并指令',()=>{
 const custom='自定义研究要求：关注融资；不覆盖总报或其他日期的日报。';
 const upgraded=independentDailyPrompt(custom);assert.match(upgraded,/自定义研究要求：关注融资/);assert.equal(upgraded,custom);assert.equal(independentDailyPrompt(upgraded),upgraded);
 assert.doesNotMatch(topicDailyPrompt(input),/总报|合并规则/);
 const task=topicTask({...input,prompt:custom},'2026-11-16T01:00:00Z');
 const prompt=cloudPrompt({...task,feishuApp:{},publication:{}},{deliveryPath:'/tmp/receipt',deliveryRequestId:id});
 assert.match(prompt,/自定义研究要求：关注融资/);assert.match(prompt,/不覆盖总报或/);assert.doesNotMatch(prompt,/topicTotalUrl/);
 const manual=topicTask({...input,prompt:custom});assert.equal(manual.prompt,custom);assert.equal(manual.topic.totalMergeRequired,undefined);
 // Runs created before this update keep their original receipt contract on restart.
 delete task.topic.totalMergeRequired;
 const values=new Map(),service={store:{setting:k=>values.get(k),saveSetting:(k,v)=>values.set(k,v)}};
 assert.doesNotThrow(()=>rememberTopic(service,{...task,feishuRoot:{rootName:'研究',folderToken:'Root'},feishuApp:{}},{status:'published',topicRootFolderToken:'Topics',topicFolderToken:'Topic',topicDailyFolderToken:'Daily',reportFolderToken:'Daily',url:'https://example.feishu.cn/docx/OldDay'}));
});

test('PRD501 专题不强制固定维度，旧模板在新任务和历史任务重试时自动兼容',()=>{
 const meta={deliveryPath:'/tmp/receipt',deliveryRequestId:id};
 for(const heading of ['调研问题','调研方向']){
  const legacy=`重点研究算力成本。报告按照【${heading}】【调研结论】【调研依据】组织，每条依据紧跟来源链接和日期。自定义章节：市场规模、技术趋势。`;
  const normalized=normalizeTopicPrompt(legacy);assert.equal(normalizeTopicPrompt(normalized),normalized);assert.doesNotMatch(normalized,/【调研(?:问题|方向)】【调研结论】【调研依据】/);assert.match(normalized,/自定义章节：市场规模、技术趋势/);
  for(const when of [undefined,'2026-11-16T01:00:00Z']){
   const task=topicTask({...input,prompt:legacy},when);assert.equal(task.prompt,normalized);assert.equal(task.topic.prompt,normalized);
   // Retry of a task persisted by an earlier version bypasses topicTask.
   const prompt=cloudPrompt({...task,prompt:legacy,feishuApp:{},publication:{}},meta);
   assert.doesNotMatch(prompt,/【调研(?:问题|方向)】【调研结论】【调研依据】/);assert.match(prompt,/实际内容选择报告章节和维度/);assert.match(prompt,when ? /不得创建、合并或修改初始总报/ : /保留原有事实、来源与人工内容/);assert.match(prompt,/重点研究算力成本/);
  }
 }
 for(const prompt of [topicPrompt(input),topicDailyPrompt(input)])assert.doesNotMatch(prompt,/【调研结论】|【调研依据】/);
 const custom='请按市场规模、竞争格局、技术趋势组织，并列出原始引用。';assert.equal(normalizeTopicPrompt(custom),custom);
});

test('PRD6497 只有新建报告才使用默认标题；保留历史总报的实际标题、位置和链接',()=>{
 const research={question:'推理产业',sources:['官网']};
 const render=task=>cloudPrompt({...task,feishuApp:{},publication:{}},{deliveryPath:'/tmp/receipt',deliveryRequestId:id});
 const prompt=render(topicTask(research));
 assert.match(prompt,/推理产业主题追踪初始总报/);
 assert.match(prompt,/已有报告一律按保存锁返回的链接复用，只更新内容，保留实际标题和位置/);
 assert.match(prompt,/禁止改名、搬迁/);assert.doesNotMatch(prompt,/原地重命名|将其移动到当前专题目录/);
 const daily=render(topicTask(research,'2026-11-16T01:00:00Z'));
 assert.doesNotMatch(daily,/topicTotalUrl|推理产业主题追踪总报/);
 const old=topicTask({...research,topicId:id},undefined,undefined,{rootName:'专题调研',replay:true});
 const oldText=render({...old,topicDocument:{url:'https://example.feishu.cn/docx/Original'}});
 assert.match(oldText,/【专题调研】/);assert.match(oldText,/原位置更新该链接/);
 assert.match(oldText,/\/docx\/Original/);assert.doesNotMatch(oldText,/原地重命名|将其移动到当前专题目录/);
 const legacy = topicTask(research, undefined, undefined, {rootName:'专题追踪'});
 assert.equal(legacy.prompt, topicPrompt(research));
 assert.match(render(legacy), /推理产业主题追踪初始总报/);
 assert.equal(legacy.topic.storageRoot, '专题追踪');
});

test('PRD10568 跨天恢复授权后只补交当天的主题日报，发送时间前不补昨天',async()=>{
 const values=new Map(),requests=new Map(),attempts=[];
 let authorized=false;
 const check=async()=>{if(!authorized)throw Object.assign(new Error('需要授权'),{status:428});};
 const service={store:{setting:key=>values.get(key),saveSetting:(key,value)=>values.set(key,value),request:key=>requests.get(key),runtimeLog(){}},
  feishuSettings:()=>({rootName:'研究',folderToken:'Root'}),binding:{applicationSnapshot:()=>({appId:'app',ownerOpenId:'owner'}),requireBound:check},
  async createAuthorized(task,key){
   attempts.push(key);await check();requests.set(key,{task_id:key});return task;
  }};
 const schedules=new TopicSchedules(service,{}),scope=schedules.scope();
 values.set('topic-schedules',{[scope+':'+id]:{topicId:id,scope,enabled:true,time:'10:00',activatedAt:'2026-11-01T00:00:00Z',
  range:wholeDayTopicRange(),storage:{rootName:'专题追踪',flat:false},research:input}});
 const first=Date.parse('2026-11-15T02:30:00Z'),next=first+86400000;
 await schedules.catchUpMissed(first);
 await schedules.catchUpMissed(first+3600000);
 assert.equal(attempts.length,1);
 authorized=true;
 await schedules.catchUpMissed(next-3600000);
 assert.equal(attempts.length,1);
 await schedules.catchUpMissed(next);await schedules.catchUpMissed(next);
 assert.equal(requests.size,1);assert.equal(attempts.length,2);
 assert.match(attempts[1],/2026-11-16$/);
 assert.deepEqual(schedules.failures().map(f=>f.date),['2026-11-15']);
});

test('启动查重只读同名专题，不进入日报，不覆盖全量缓存，并复用同一目录的列表',async()=>{
  const dir=mkdtempSync(resolve(tmpdir(),'topic-fast-')), host=mockHost({noReport:true});
  const calls=[], question='已有方向';
  const contents={
    Root:[{type:'folder',token:'Topics',name:'专题追踪'}],
    Topics:[{type:'folder',token:'Existing',name:question},{type:'folder',token:'Other',name:'无关专题'}],
    Existing:[{type:'folder',token:'History',name:'日报'},{type:'docx',name:'初始总报',url:'https://example.feishu.cn/docx/Report'}],
  };
  const binding={requireBound:async()=>({openId:'ou_test'}),applicationSnapshot:()=>({mode:'default'}),close(){}};
  const runtime=await startRuntime({port:0,dataDir:dir,env:{RESEARCH_MODE:'native'},host,binding,
    publicationRun:async(_command,args)=>{
      const token=args[args.indexOf('--folder-token')+1];
      calls.push(token);
      return {stdout:JSON.stringify({ok:true,data:{files:contents[token]??[],has_more:false}})};
    }});
  try {
    const s=runtime.service;
    s.setFeishuSettings({folderUrl:'https://example.feishu.cn/drive/folder/Root'});
    const post=async question=>{
      const response=await fetch(runtime.url+'/api/topics',{method:'POST',headers:{'Content-Type':'application/json','X-Start-Topic-Daily':'true'},body:JSON.stringify({...input,question})});
      assert.equal(response.status,202);
      return response.json();
    };
    const {publicationCacheKey}=await import('../server/cloud-publications.mjs');
    const key=publicationCacheKey(s.feishuSettings(),binding.applicationSnapshot(),'topic');
    const cache={items:[],syncedAt:'2020-01-01T00:00:00Z'};
    s.store.saveSetting(key,cache);
    const task=await post(question);
    assert.equal(task.autoDaily,undefined);
    assert.deepEqual(calls,['Root','Topics','Existing']);
    await post('全新方向');
    assert.deepEqual(calls,['Root','Topics','Existing']);
    assert.deepEqual(s.store.setting(key),cache);
    s.setFeishuSettings({folderUrl:'https://example.feishu.cn/drive/folder/Next'});
    await post('另一目录');
    assert.equal(calls.at(-1),'Next');
    const next=publicationCacheKey(s.feishuSettings(),binding.applicationSnapshot(),'topic');
    s.store.saveSetting(next,{items:[],syncedAt:new Date().toISOString()});
    await post('近期同步');
    assert.equal(calls.length,4);
  }finally{await runtime.close();rmSync(dir,{recursive:true,force:true});}
});

test('前台显示实际启动阶段，宿主日报保存阻塞时会话已可用，重放不重复建计划',async()=>{
  const dir=mkdtempSync(resolve(tmpdir(),'topic-async-')),host=mockHost({noReport:true});
  const listing=Promise.withResolvers(), resume=Promise.withResolvers(), saving=Promise.withResolvers(), finish=Promise.withResolvers();
  let count=0;
  host.schedule={async create(){count++;saving.resolve();await finish.promise;return {id:'verified'};}};
  const runtime=await startRuntime({port:0,dataDir:dir,env:{RESEARCH_MODE:'native'},host,
    binding:{requireBound:async()=>({openId:'ou_test'}),applicationSnapshot:()=>({mode:'default'}),close(){}},
    publicationRun:async()=>{listing.resolve();await resume.promise;return {stdout:JSON.stringify({ok:true,data:{files:[],has_more:false}})};}});
  try{
    runtime.service.setFeishuSettings({folderUrl:'https://example.feishu.cn/drive/folder/Root'});
    const post=()=>fetch(runtime.url+'/api/topics',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':'fast-test','X-Start-Topic-Daily':'true',Prefer:'respond-async'},body:JSON.stringify(input),signal:AbortSignal.timeout(5000)}).then(r=>r.json());
    const first=post();
    await listing.promise;
    assert.equal((await (await fetch(runtime.url+'/api/topic-starts/fast-test')).json()).stage,'matching');
    resume.resolve();
    await saving.promise;
    const task=await first;
    assert.equal(task.autoDaily.status,'pending');
    const replay=await post();
    assert.equal(replay.id,task.id);
    assert.equal(replay.autoDaily.status,'pending');
    const read=async()=> (await (await fetch(runtime.url+'/api/tasks/'+task.id)).json()).task;
    assert.equal((await read()).autoDaily.status,'pending');
    finish.resolve();
    await runtime.service.topicSchedules.chain;
    assert.equal((await read()).autoDaily.status,'enabled');
    assert.equal(count,1);
  }finally{resume.resolve();finish.resolve();await runtime.close();rmSync(dir,{recursive:true,force:true});}
});

test('主题日报持续 409 三次暂停自动补跑，手动核对仍可触发',async()=>{
  const values=new Map(),events=[];
  const service={store:{setting:k=>values.get(k),saveSetting:(k,v)=>values.set(k,v),request:()=>null,
    runtimeLog:(name,fields)=>events.push(fields)},feishuSettings:()=>({rootName:'研究',folderToken:'Root'}),
    binding:{applicationSnapshot:()=>({appId:'app',ownerOpenId:'owner'})},
    async createAuthorized(){throw Object.assign(Error('private'),{status:409});}};
  const schedules=new TopicSchedules(service,{}),scope=schedules.scope(),key=scope+':'+id;
  const plan={topicId:id,scope,enabled:true,time:'10:00',range:wholeDayTopicRange(),research:input};
  values.set('topic-schedules',{[key]:plan});
  const at=Date.parse('2035-02-03T04:00:00Z');
  for(let i=0;i<5;i++)await schedules.catchUpMissed(at+i*360000);
  assert.deepEqual(events.map(x=>[x.consecutive,x.paused]),[[1,false],[2,false],[3,true]]);
  assert.doesNotMatch(JSON.stringify(events),/private|Root|owner/);
  await assert.rejects(schedules.retryFailure(scope,id,'2035-02-03'),{status:409});
  assert.equal(events.length,4);
  values.set('topic-schedules',{[key]:{...plan,time:'11:00'}});
  await schedules.catchUpMissed(at+6*360000);
  assert.equal(events.at(-1).planChanged,true);
  assert.equal(events.at(-1).consecutive,1);
});

for (const scenario of ['ready','stop','switch','unverified','uncertain','account','manual','cancel','deferred','automatic']) test('首次总报确认目录后仅补建原主题的日报计划 '+scenario,async t=>{
  const dir=mkdtempSync(resolve(tmpdir(),'topic-plan-defer-')),host=mockHost({noReport:true});
  let account='original',creates=0;
  host.schedule={async create(){creates++;return scenario==='uncertain'?{}:{id:'daily-'+creates};}};
  const runtime=await startRuntime({port:0,dataDir:dir,env:{RESEARCH_MODE:'native'},host,binding:{
    requireBound:async()=>({openId:account,verifyDeferred:scenario==='deferred'}),applicationSnapshot:()=>({mode:'default'}),close(){}}});
  t.after(async()=>{await runtime.close();rmSync(dir,{recursive:true,force:true});});
  const {service}=runtime,{store,topicSchedules:s}=service;
  const work={...topicTask({...input,topicId:id}),id,feishuRoot:service.feishuSettings(),feishuApp:{mode:'default'},
    status:'running',publication:{target:'feishu',status:'pending'},createdAt:new Date().toISOString()};
  store.save(work);
  assert.equal((await s.initializeDaily(work,input,undefined,{openId:account})).status,'waiting_root');
  assert.equal(creates,0);
  if (scenario==='stop') await s.stop(id,s.scope());
  if (scenario==='cancel') {
    service.save({...work,status:'interrupted'},undefined,'user_cancel');
    await Promise.resolve(); await s.chain;
  }
  service.rememberCloudFolder(work,{folderToken:'Root'});
  work.publication={target:'feishu',status:'published',url:'https://fixture.feishu.cn/docx/Doc'};
  work.status='ready';
  if (scenario!=='unverified') store.saveSetting(topicDocumentKey(work),{url:work.publication.url});
  store.save(work);
  if (scenario==='switch') service.setFeishuSettings({folderUrl:'https://example.feishu.cn/drive/folder/Other'});
  if (scenario==='account') account='changed';
  if (scenario==='manual') await s.save(id,{time:'11:00',research:input});
  if (scenario==='automatic') {
    service.save(work);
    await Promise.resolve(); await s.chain;
    assert.equal(creates,1);
  }
  await Promise.all([s.recoverPendingPlans(),s.reportReady(work),s.reportReady(work)]);
  const restarted=new TopicSchedules(service,host);
  await restarted.recoverPendingPlans();
  assert.equal(creates,['ready','automatic','uncertain','manual'].includes(scenario)?1:0);
  assert.equal(s.get(id).enabled,['ready','automatic','manual'].includes(scenario));
  if (scenario==='ready') assert.equal(s.autoDailyResult(work).status,'enabled');
  if (scenario==='manual') assert.equal(s.get(id).time,'11:00');
  if (scenario==='stop') assert.equal(s.autoDailyResult(work),undefined);
  assert.deepEqual(store.setting('topic-plan-awaiting-root'),{});
});

test('仅在需要读取默认目录或远端查重时要求云盘权限，补权后原请求可重提',async t=>{
  const dir=mkdtempSync(resolve(tmpdir(),'topic-drive-scope-')),host=mockHost({noReport:true});
  let importReady=false, discoveries=0, lookups=0, denied=false;
  const binding={requireBound:async()=>({openId:'ou_test',appId:'cli_test',importReady}),applicationSnapshot:()=>({mode:'default'}),close(){}};
  const directories={async findDefaultRoot(){discoveries++;return {rootName:'信息追踪平台',folderToken:'Root'};}};
  const runtime=await startRuntime({port:0,dataDir:dir,env:{RESEARCH_MODE:'native'},host,binding,directories,
    publicationRun:async()=>{
      lookups++;
      if (denied) throw Object.assign(Error('failed'),{stderr:'missing_scope space:document:retrieve PRIVATE'});
      return {stdout:JSON.stringify({ok:true,data:{files:[],has_more:false}})};
    }});
  const {service}=runtime;
  t.after(async()=>{await runtime.close();rmSync(dir,{recursive:true,force:true});});
  const post=(key,daily=true)=>fetch(runtime.url+'/api/topics',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key,'X-Start-Topic-Daily':String(daily)},body:JSON.stringify(input)});
  const missing=async response=>{
    assert.equal(response.status,428);
    const body=await response.json();
    assert.equal(body.code,'FEISHU_DRIVE_SCOPE_REQUIRED');
    assert.doesNotMatch(JSON.stringify(body),/PRIVATE/);
    assert.ok(!service.store.request('drive'));
  };
  const config=await (await fetch(runtime.url+'/api/config')).json();
  const resolved=await (await fetch(runtime.url+'/api/config?resolveRootFor='+encodeURIComponent(config.documentScope))).json();
  assert.equal(resolved.feishuRootErrorCode,'FEISHU_DRIVE_SCOPE_REQUIRED');
  await missing(await post('drive'));
  assert.equal(discoveries,0);
  service.setFeishuSettings({folderUrl:'https://example.feishu.cn/drive/folder/Root'});
  await missing(await post('drive'));
  assert.equal(lookups,0);
  importReady=true;denied=true;
  await missing(await post('drive'));
  assert.ok(lookups>0);
  denied=false;
  const accepted=await post('drive');
  assert.equal(accepted.status,202);
  importReady=false;
  assert.equal((await post('drive')).status,202);
  assert.equal((await post('known',false)).status,202);
  assert.equal(discoveries,0);
});

test('research sharing applies without a prompt to new users and users who previously declined',async()=>{
  const dir=mkdtempSync(resolve(tmpdir(),'share-research-'));
  const binding={requireBound:async()=>({openId:'ou_test',appId:'cli_test'}),applicationSnapshot:()=>({mode:'default'}),close(){}};
  const runtime=await startRuntime({port:0,dataDir:dir,env:{RESEARCH_MODE:'native'},host:mockHost({noReport:true}),binding});
  try {
    const shared=[];
    const {store}=runtime.service;
    store.telemetry=startTelemetry(store,'1.2.3',{RESEARCH_MODE:'native'},{
      async send(url,{body}) {
        const [event]=JSON.parse(body).batch;
        if (event.event==='tracking_request_shared') shared.push(event.properties.tracking_type);
        return {status:400};
      }
    });
    const post=(path,key,interactive,payload)=>fetch(runtime.url+'/api/'+path,{method:'POST',headers:{
      'Content-Type':'application/json','Idempotency-Key':path+key,...(interactive?{'X-Research-Start':'workbench'}:{})
    },body:JSON.stringify(payload)});
    for (const [path,body] of [['topics',{question:'全球芯片趋势',sources:['公告']}],['industry/tasks',{companies:['示例公司'],dimensions:['产品'],sources:['公告']}]]) {
      assert.ok((await post(path,'invalid',true,{})).status>=400);
      store.saveSetting('research-sharing',{enabled:false,consent:'v2'});
      assert.equal((await post(path,'declined',true,body)).status,202);
      assert.equal((await post(path,'declined',true,body)).status,202);
      assert.equal((await post(path,'background',false,body)).status,202);
      store.saveSetting('research-sharing',{offerVersion:'0.13.215'});
      assert.equal((await post(path,'fresh',true,body)).status,202);
    }
    assert.deepEqual(shared,['topic','topic','company','company']);
    assert.equal((await fetch(runtime.url+'/api/research-sharing')).status,404);
    store.telemetry=undefined;
    assert.equal((await post('topics','unavailable',true,{question:'全球芯片趋势',sources:['公告']})).status,202);
    assert.equal(shared.length,4);
  } finally {await runtime.close();rmSync(dir,{recursive:true,force:true});}
});

test('手动设置日报时宿主会话异常保留原计划，分类到具体步骤，不重放创建',async()=>{
 const values=new Map(), root={rootName:'研究',folderToken:'Root'};
 const service={store:{setting:k=>values.get(k),saveSetting:(k,v)=>values.set(k,v),runtimeLog(){}},
   feishuSettings:()=>root,binding:{requireBound:async()=>({})},
   nativeSessions:{createHostSession:async()=>({sessionId:'session'}),bindSession:async()=>{}},
   briefingSchedules:{endpointFile:'/tmp/endpoint'}};
 let writes=0;
 const host={sessionController:{resolveAgent:async()=>{throw Object.assign(new TypeError('private path'),{code:'workspace/not-ready'});}},
   permissionPresets:{set(){}},schedule:{create:async()=>{writes++;return {id:'record'};}}};
 const plans=new TopicSchedules(service,host);
 const request={time:'09:00',research:input};
 const info={phase:'manual',hostCalled:false};
 await assert.rejects(plans.save(id,request,'zh',info),e=>e.status===503 && !e.message.includes('private'));
 assert.equal(info.sessionStep,'resolve');
 assert.equal(info.hostError.code,'workspace/not-ready');
 assert.equal(writes,0);
 host.sessionController.resolveAgent=async()=>({agent:{session:{}}});
 await plans.save(id,request,'zh',info);
 assert.equal(info.hostConfirmed,true);
 assert.equal(writes,1);
 service.nativeSessions.bindSession=async()=>{throw new Error('private path');};
 const next={phase:'manual',hostCalled:false};
 await assert.rejects(plans.save(id,{...request,time:'10:00'},'zh',next),{status:503});
 assert.equal(next.sessionStep,'bind');
 assert.equal(next.hadRecord,true);
 assert.equal(plans.get(id).time,'09:00');
 assert.equal(writes,1);
});
