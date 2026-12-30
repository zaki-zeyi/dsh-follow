import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {startRuntime} from '../server/runtime.mjs';
import {topicTask,topicDocumentKey,topicDailyDocumentKey,topicFolderKey,topicCloudPrompt} from '../server/topics.mjs';
import {locationKey} from '../server/storage-locations.mjs';
import {handoffContext,verifyHandoff} from '../server/agent-handoff.mjs';
import {mockHost} from './fixtures/fake-native-host.mjs';
import {parseHandoff} from '../scripts/fixtures/agent-result.mjs';
import {until} from './helpers.mjs';

const url='https://example.feishu.cn/docx/TestAgentReport';
async function setup(t, options={}) {
  const dir=mkdtempSync(resolve(tmpdir(),'agent-handoff-'));
  const host=mockHost(), calls=[], notices=[];
  const app={mode:'custom',profile:'bound-profile',appId:'cli_handoff',ownerOpenId:'ou_private'};
  const binding={command:process.execPath,applicationSnapshot:()=>({...app,appSecret:'PRIVATE_SECRET'}),
    requireBound:async()=>({openId:app.ownerOpenId,appId:app.appId}),close(){}};
  const documents={
    async files(_app,parent){calls.push(['list',parent]);return options.wrongParent || (options.lag && calls.length===1)?[]:[{token:'TestAgentReport',url}];},
    async read(_app,link){calls.push(['read',link]);return {content:options.content??'报告正文'};},
    async create(){assert.fail('平台不得创建文档');},
    async update(){assert.fail('平台不得写入文档');},
  };
  const runtime=await startRuntime({dataDir:dir,port:0,host,env:{RESEARCH_MODE:'native'},binding,
    directories:{prepare(){assert.fail('平台不得创建目录');}},queuedDocuments:documents});
  const {service}=runtime;
  service.handoffDelay=async()=>{};
  t.after(async()=>{await runtime.close();rmSync(dir,{recursive:true,force:true});});
  service.setFeishuSettings({rootName:'原目录',folderUrl:'https://example.feishu.cn/drive/folder/root?private=do-not-copy'});
  if (options.known) {
    binding.json=async args=>{
      if(args[0]==='auth') return {appId:app.appId,identities:{
        user:{openId:app.ownerOpenId,available:true,verified:true},bot:{available:true,verified:true}}};
      assert.equal(args[1],'+messages-send');
      notices.push('feishu');
      return {ok:true,data:{message_id:'om_sent',chat_id:'oc_direct'}};
    };
  } else service.notifications.send=async id=>{assert.equal(service.require(id).status,'ready');notices.push('feishu');};
  service.wechatNotifications.report=async task=>{assert.equal(task.status,'ready');notices.push('wechat');};
  const messages=[];
  host.sessionController.prompt=async request=>{
    messages.push(request.content[0].text);
    host.emit(request.sessionId,'turn/start');
    return {accepted:true};
  };
  const input=topicTask({question:'deepseek大模型发布',sources:['全网'],requirements:options.requirements??'制作成html方便我查看'},options.daily ? Date.now() : undefined);
  if (options.locations) service.store.saveSetting(locationKey(service.feishuSettings(),app), options.locations);
  if (options.known) {
    const key=topicFolderKey({...input,feishuRoot:service.feishuSettings(),feishuApp:app});
    service.store.saveSetting(key,options.known);
  }
  const {id}=await service.createAuthorized(input);
  await until(()=>messages.length);
  const current=()=>service.require(id), meta=service.store.terminal(current().terminalId);
  const {context,deliveryPath,requestId}=parseHandoff(messages[0]);
  const write=(changes={})=>writeFileSync(deliveryPath,JSON.stringify({requestId,folderToken:'root',
    status:'published',url,topicRootFolderToken:'topics',topicFolderToken:'subject',reportFolderToken:'subject',...changes}));
  const end=(kind='completed')=>host.emit(meta.sessionId,'turn/end',{kind});
  return {messages,context,meta,write,current,end,service,input,host,calls,notices};
}

test('原生会话直接收到完整需求、绑定上下文和回执地址，额外 HTML 要求不影响默认报告验收和通知',async t=>{
  const f=await setup(t), {messages,meta,context}=f;
  assert.ok(messages[0].startsWith(f.input.prompt+'\n\n'));
  assert.match(messages[0],/制作成html方便我查看/);
  assert.doesNotMatch(messages[0],/PRIVATE_SECRET|ou_private|do-not-copy|只提交|正文文件|立即结束|保存锁|queued-save|prompt-.*\.txt/);
  assert.match(context.飞书.命令,/--profile bound-profile/);
  assert.equal(context.飞书.根目录ID,'root');
  const config=JSON.parse(readFileSync(resolve(meta.larkClientPath,'..','lark-agent-config.json'),'utf8'));
  assert.equal(config.managedFolders,false);assert.equal(config.platformWrites,false);
  assert.equal(meta.queuedSavePath,undefined);assert.equal(meta.writeGuard,undefined);
  assert.ok(!readdirSync(meta.cwd).some(name=>name.endsWith('.txt')));
  assert.match(messages[0],/回执状态只反映默认任务/);
  assert.doesNotMatch(messages[0],/本地交付目录|files|检查文件|交付文件名/);
  assert.equal(meta.outputDir,undefined);
  f.write();
  f.service.nativeSessions.observeDeliveries();
  assert.equal(f.current().status,'running');assert.deepEqual(f.notices,[]);
  f.end();
  await until(()=>!f.service.active.size);
  assert.equal(f.current().status,'ready',f.current().error);
  assert.equal(f.current().deliveredFiles,undefined);
  assert.equal(f.current().publication.files,undefined);
  assert.equal(f.current().publication.owner,'agent');
  assert.deepEqual(f.calls,[['list','subject'],['read',url]]);
  assert.deepEqual(f.notices,['wechat','feishu']);
  assert.equal(f.service.store.setting(topicDocumentKey(f.current())).url,url);
  f.service.nativeSessions.observeDeliveries();
  assert.equal(messages.length,1);assert.equal(f.notices.length,2);
});

for (const [requirements,extra] of [
  ['输出 PDF、Excel 和一份 HTML 文件',{}],
  ['另附 HTML 供我离线查看',{files:['../未交付.html']}],
  ['请再做一个图表并把结果发到原生对话',{files:{label:'未交付'},extraStatus:'failed'}],
]) test('工作台忽略自定义交付状态和附件字段，保留用户原文 · '+requirements,async t=>{
  const f=await setup(t,{requirements});
  assert.ok(f.messages[0].includes(requirements));
  f.write(extra);f.end();
  await until(()=>!f.service.active.size);
  assert.equal(f.current().status,'ready',f.current().error);
  assert.equal(f.current().publication.files,undefined);
  assert.equal(f.current().publication.extraStatus,undefined);
  assert.deepEqual(f.notices,['wechat','feishu']);
});

for (const [label,options,changes,reason] of [

  ['旧编号',{}, {requestId:crypto.randomUUID()},/回执/],
  ['空文档',{content:' '},{},/为空/],['目录不符',{wrongParent:true},{},/未找到/],
  ['错误主题目录',{requirements:'不用生成 HTML 文件'}, {topicFolderToken:'another'},/本专题对应目录/],
]) test('验收拒绝'+label+'，不发通知、不登记链接、不追加对话',async t=>{
  const f=await setup(t,options);
  if(changes)f.write(changes);
  f.end();
  await until(()=>!f.service.active.size);
  assert.equal(f.current().status,'failed');assert.match(f.current().error,reason);
  assert.deepEqual(f.notices,[]);assert.equal(f.messages.length,1);
  assert.equal(f.service.store.setting(topicDocumentKey(f.current())),null);
  const check=f.service.store.terminal(f.meta.id).receiptTrace.check;
  if (label==='空文档') assert.deepEqual(check,{step:'content',inFolder:true,nonempty:false,folderSource:'report',directoryReads:1,directoryResult:'matched'});
  if (label==='目录不符') assert.deepEqual(check,{step:'directory',inFolder:false,folderSource:'report',directoryReads:5,directoryWait:37000,directoryResult:'not_found'});
  if (label==='错误主题目录') {
    assert.deepEqual(f.calls,[]);
    assert.equal(check.directoryReason,'report_parent');
    assert.equal(f.current().reportRetry.state,'stopped');
    assert.equal(f.service.scheduledRecovery.pending.has(f.current().id),false);
  }
});

test('取消不能被成功回执覆盖',async t=>{
  const f=await setup(t,{requirements:'不需要 HTML 文件'});
  f.write();f.end('cancelled');
  await until(()=>!f.service.active.size);
  assert.equal(f.current().status,'interrupted');assert.deepEqual(f.notices,[]);
});

test('飞书刚写入暂时查不到时仅复查，用户明确不要 HTML 时无需附件',async t=>{
  const f=await setup(t,{lag:true,requirements:'不用生成 HTML 文件'});
  f.write({reportFolderToken:undefined});f.end();
  await until(()=>!f.service.active.size);
  assert.equal(f.current().status,'ready',f.current().error);
  const check=f.service.store.terminal(f.meta.id).receiptTrace.check;
  assert.equal(check.folderSource,'topic');
  assert.equal(check.directoryWait,2000);
  assert.deepEqual(f.calls,[['list','subject'],['list','subject'],['read',url]]);
  assert.equal(f.messages.length,1);
});
test('飞书验收失败后在原会话纠正报告链接，核验通过后只通知一次',async t=>{
  const f=await setup(t);
  const wrongUrl='https://example.feishu.cn/docx/OtherReport';
  f.write({url:wrongUrl});f.end();
  await until(()=>!f.service.active.size);
  assert.equal(f.current().status,'failed');
  assert.equal(f.current().previousDelivery.待核对文档,wrongUrl);
  assert.deepEqual(f.notices,[]);
  f.host.emit(f.meta.sessionId,'turn/start');
  f.write();f.end();
  await until(()=>f.current().status==='ready');
  assert.equal(f.current().previousDelivery,undefined);
  assert.deepEqual(f.notices,['wechat','feishu']);
});

test('回执缺失在原会话补交，单次运行只通知一次',async t=>{
  const f=await setup(t);
  f.end();
  await until(()=>f.messages.length===2,9000);
  assert.match(f.messages[1],/第1次补交/);
  assert.ok(f.messages[1].includes(f.meta.deliveryRequestId));
  f.write(); f.end();
  await until(()=>!f.service.active.size);
  assert.equal(f.current().status,'ready',f.current().error);
  assert.equal(f.current().runs.length,1);
  assert.deepEqual(f.notices,['wechat','feishu']);
  const trace=f.service.store.terminal(f.meta.id).receiptTrace;
  assert.equal(trace.method,'ai_resubmit');
  assert.equal(trace.verified,true);
});

for (const [code,state,hint] of [
  ['INVALID_API_KEY','model_auth',/鉴权失败/],['MODEL_NOT_FOUND','model_missing',/模型不存在/],
]) test('模型配置错误暂停自动重试并保留人工操作 '+code,async t=>{
  const f=await setup(t);
  f.host.emit(f.meta.sessionId,'turn/end',{kind:'error',error:{code,message:'private-key'}});
  await until(()=>!f.service.active.size);
  assert.equal(f.current().status,'failed');
  assert.match(f.current().error,hint);
  assert.equal(f.current().reportRetry?.state,state);
  assert.equal(f.current().reportRetry?.nextAt,undefined);
  assert.equal(f.messages.length,1);
  await f.service.scheduledRecovery.modelChanged();
  await until(()=>f.messages.length===2);
  assert.equal(f.current().dailyRecovery.attempts,1);
  f.host.emit(f.current().nativeSessionId,'turn/end',{kind:'error',error:{code}});
  await until(()=>!f.service.active.size);
  await f.service.scheduledRecovery.tick();
  assert.equal(f.messages.length,2);
});

test('Agent 失败只保存分类诊断，不能用已生成标记替代交付',async t=>{
  const f=await setup(t);
  f.write({status:'failed',error:'写入未完成',failureStage:'feishu_write',failureReason:'permission',reportGenerated:true});
  f.end();
  await until(()=>!f.service.active.size);
  const trace=f.service.store.terminal(f.meta.id).receiptTrace;
  assert.equal(f.current().status,'failed');
  assert.equal(trace.step,'inspect');
  assert.deepEqual([trace.agentStage,trace.agentReason,trace.generated],['feishu_write','permission',true]);
  assert.deepEqual(f.notices,[]);
});

test('专题日报只用日报子目录，延迟复核期间更换身份立即停止',async()=>{
  const task={id:'t',topic:{topicId:'topic',workflowVersion:468,window:{}},terminalId:'terminal',
    nativeSessionId:'session',feishuApp:{mode:'default'},feishuRoot:{rootName:'root',folderToken:'Root'},
    topicLibrary:{folderToken:'Subject',dailyFolderToken:'Daily',topicsFolderToken:'Topics'}};
  const meta={id:'terminal',taskId:'t',sessionId:'session',deliveryRequestId:'request'};
  const receipt={requestId:'request',url,folderToken:'Root',topicRootFolderToken:'Topics',
    topicFolderToken:'Subject',topicDailyFolderToken:'Daily'};
  const calls=[];
  let owner='original', lag=false;
  const service={binding:{async requireBound(){return {openId:owner};}},store:{setting(){},list(){return [];}},
    require:()=>task,feishuSettings:()=>task.feishuRoot,assertStorageLocation(){},
    handoffDelay:async()=>{owner='changed';},
    queuedSaves:{documents:{async files(_,parent){calls.push(parent);return lag ? [] : [{token:'TestAgentReport'}];},
      async read(){return {content:'正文'};}}}};
  const check={};
  await verifyHandoff(service,task,meta,receipt,undefined,false,check);
  assert.equal(check.folderSource,'daily');
  assert.equal(receipt.reportFolderToken,'Daily');
  await assert.rejects(verifyHandoff(service,task,meta,{...receipt,reportFolderToken:'Subject'}),/本专题对应目录/);
  await assert.rejects(verifyHandoff(service,task,meta,{...receipt,topicDailyFolderToken:undefined}),/缺少/);
  lag=true;
  await assert.rejects(verifyHandoff(service,task,meta,receipt),/飞书身份/);
  assert.deepEqual(calls,['Daily','Daily']);
});

test('模型切换不重跑已出现写入、已过期或账号不符的任务',async t=>{
  const f=await setup(t);
  f.host.emit(f.meta.sessionId,'turn/end',{kind:'error',error:{code:'MODEL_NOT_FOUND'}});
  await until(()=>!f.service.active.size);
  const original=f.current();
  for (const patch of [{previousDelivery:{待核对文档:url}},{createdAt:'2001-01-01T00:00:00Z'},
    {feishuApp:{...original.feishuApp,ownerOpenId:'other'}},{dailyRecovery:{attempts:3}}]) {
    f.service.store.save({...original,...patch});
    await f.service.scheduledRecovery.modelChanged();
    assert.equal(f.current().status,'failed');
  }
  assert.equal(f.messages.length,1);
});

test('默认模型连续鉴权失败阻止新建和重试，确认后只先放行一个实际任务',async t=>{
  const f=await setup(t);
  const {service,host}=f;
  const fail=async id=>{
    host.emit(id,'turn/end',{kind:'error',error:{status:401}});
    await until(()=>!service.active.size);
  };
  await fail(f.meta.sessionId);
  assert.equal(service.workbenchModels.status().pause,undefined);
  const second=await service.createAuthorized(f.input,'repeat');
  await until(()=>f.messages.length===2);
  await fail(service.require(second.id).nativeSessionId);
  const guard=service.workbenchModels.status().pause;
  assert.equal(guard.reason,'authentication');
  assert.equal((await service.createAuthorized(f.input,'repeat')).id,second.id);
  await assert.rejects(service.createAuthorized(f.input,'blocked'),{code:'MODEL_AUTH_PAUSED'});
  assert.ok(!service.store.request('blocked'));
  assert.throws(()=>service.retry(second.id,'research'),{code:'MODEL_AUTH_PAUSED'});
  assert.equal(f.messages.length,2);
  service.workbenchModels.confirmAuth(guard.id);
  await until(()=>f.messages.length===3);
  assert.equal(service.active.size,1);
  assert.equal(service.queue.length,0);
  await service.scheduledRecovery.tick();
  assert.equal(f.messages.length,3);
  const [active]=service.active.keys();
  await fail(service.require(active).nativeSessionId);
  assert.equal(service.workbenchModels.status().pause.reason,'authentication');
  assert.equal(f.messages.length,3);
});

test('共享退避挡住已到重试时间的另一份报告，等待不占尝试次数',async t=>{
  const f=await setup(t), {service,host}=f;
  const guard=service.workbenchModels.guard;
  // Keep the simulated backoff inside the task's Beijing day, even on a late-night CI run.
  const day=new Date(Date.parse(f.current().createdAt)+8*3600000).toISOString().slice(0,10);
  let now=Date.parse(day+'T12:00:00+08:00');
  guard.now=()=>now;
  service.scheduledRecovery.now=()=>now;
  host.emit(f.meta.sessionId,'turn/end',{kind:'error',error:{status:502}});
  await until(()=>!service.active.size);
  const due=f.current().reportRetry.nextAt;
  now=due-5000;
  const second=await service.createAuthorized(f.input,'rate-limited');
  await until(()=>f.messages.length===2);
  host.emit(service.require(second.id).nativeSessionId,'turn/end',{kind:'error',error:{status:429}});
  await until(()=>!service.active.size);
  now=due+1000;
  await service.scheduledRecovery.tick();
  assert.equal(f.messages.length,2);
  assert.equal(f.current().reportRetry.attempts,0);
  await assert.rejects(service.createAuthorized(f.input,'too-soon'),{code:'MODEL_RATE_PAUSED'});
  now=service.workbenchModels.status().pause.retryAt+1;
  await service.scheduledRecovery.tick();
  await until(()=>f.messages.length===3);
  assert.equal(service.active.size,1);
  assert.equal(service.queue.length,0);
  assert.equal(f.current().dailyRecovery.attempts,1);
  host.emit(f.current().nativeSessionId,'turn/end',{kind:'error',error:{status:429}});
  await until(()=>!service.active.size);
  assert.equal(service.workbenchModels.status().pause.retryAt,now+15*60_000);
});

test('格式纠正后的链接也必须命中报告目录，未核验不通知',async t=>{
  const f=await setup(t,{wrongParent:true});
  f.write({url:url+'。'}); f.end();
  await until(()=>!f.service.active.size);
  assert.equal(f.current().status,'failed');
  assert.equal(f.service.store.terminal(f.meta.id).receiptTrace.urlNormalized,true);
  assert.ok(f.calls.some(([kind])=>kind==='list'));
  assert.deepEqual(f.notices,[]);
});

const known = {topicsFolderToken:'topics',folderToken:'subject',dailyFolderToken:'DailyNmExample'};
for (const daily of [true,false]) test((daily?'专题日报':'初始总报')+'只填一次目标目录，旧回执漏字时只读原文档，完成和通知各一次',async t=>{
  const f=await setup(t,{daily,known});
  const field=daily?'topicDailyFolderToken':'topicFolderToken';
  const target=daily?known.dailyFolderToken:known.folderToken;
  const {receipt}=handoffContext(f.current(),f.meta,f.service.store);
  assert.equal(receipt[field],target);
  assert.equal(Object.hasOwn(receipt,'reportFolderToken'),false);
  for(const prompt of [f.messages[0],topicCloudPrompt(f.current(),f.meta)]) {
    assert.equal(prompt.includes('reportFolderToken'),false);
    assert.equal(prompt.split('"'+field+'"').length,2);
  }
  const typo=daily?target.replace('Nm',''):target.replace('je','');
  f.write({...receipt,url,reportFolderToken:typo});f.end();
  await until(()=>!f.service.active.size);
  const task=f.current();
  assert.equal(task.status,'ready',task.error);
  assert.equal(task.notification?.status,'sent',JSON.stringify(task.notification));
  assert.equal(task.publication[field],target);
  assert.equal(task.publication.reportFolderToken,target);
  const docKey=daily?topicDailyDocumentKey:topicDocumentKey;
  assert.equal(f.service.store.setting(docKey(task)).url,url);
  assert.equal(f.service.store.terminal(f.meta.id).receiptTrace.check.directoryCorrected,true);
  f.service.nativeSessions.observeDeliveries();
  await f.service.scheduledRecovery.tick();
  assert.deepEqual(f.calls,[['list',target],['read',url]]);
  assert.equal(f.messages.length,1);
  assert.equal(task.runs.length,1);
  assert.deepEqual(f.notices,['wechat','feishu']);
});

test('冲突回执找不到原文档时停止重做，保留原链接，不通知或改写目录',async t=>{
  const f=await setup(t,{daily:true,known,wrongParent:true});
  f.write({topicDailyFolderToken:known.dailyFolderToken,reportFolderToken:'DailyExample'});f.end();
  await until(()=>!f.service.active.size);
  const task=f.current();
  assert.equal(task.status,'failed');
  assert.equal(task.reportRetry.state,'stopped');
  assert.equal(task.previousDelivery.待核对文档,url);
  assert.equal(f.service.store.setting(topicDailyDocumentKey(task)),null);
  assert.equal(f.service.store.setting(topicFolderKey(task)).dailyFolderToken,known.dailyFolderToken);
  assert.deepEqual(f.calls,Array(5).fill(['list',known.dailyFolderToken]));
  assert.equal(f.service.scheduledRecovery.pending.has(task.id),false);
  assert.deepEqual(f.notices,[]);
  assert.equal(f.messages.length,1);
});

function conflictingDaily() {
  const task={id:'t',topic:{topicId:'topic',workflowVersion:468,window:{}},terminalId:'terminal',
    nativeSessionId:'session',feishuApp:{mode:'default'},feishuRoot:{rootName:'root',folderToken:'Root'},
    topicLibrary:{...known}};
  const meta={id:'terminal',taskId:'t',sessionId:'session',deliveryRequestId:'request'};
  const receipt={requestId:'request',url,folderToken:'Root',topicRootFolderToken:'topics',
    topicFolderToken:'subject',topicDailyFolderToken:known.dailyFolderToken,reportFolderToken:'DailyExample'};
  const calls=[],waits=[];
  const documents={
    async files(_,parent){calls.push(parent);return [{token:'TestAgentReport',parent_token:known.dailyFolderToken}];},
    async read(){calls.push('read');return {content:'非空日报'};},
  };
  const service={binding:{async requireBound(){return {openId:'original'};}},store:{setting(){}},
    require:()=>task,feishuSettings:()=>task.feishuRoot,assertStorageLocation(){},
    handoffDelay:async ms=>{waits.push(ms);},queuedSaves:{documents}};
  const verify=()=>verifyHandoff(service,task,meta,receipt);
  return {task,receipt,service,documents,verify,calls,waits};
}

test('临时查询错误只重试核验，目标目录以已确认的记录为准',async()=>{
  const f=conflictingDaily();
  const list=f.documents.files;
  f.documents.files=async(...args)=>{
    if(f.waits.length<2) throw new Error('临时查询错误');
    return list(...args);
  };
  await f.verify();
  assert.deepEqual(f.waits,[1200,3000]);
  assert.deepEqual(f.calls,[known.dailyFolderToken,'read']);
  assert.equal(f.receipt.reportFolderToken,known.dailyFolderToken);
  const single=conflictingDaily();
  delete single.receipt.reportFolderToken;
  single.receipt.topicDailyFolderToken='DailyExample';
  await single.verify();
  assert.equal(single.receipt.topicDailyFolderToken,known.dailyFolderToken);
  assert.equal(single.receipt.reportFolderToken,known.dailyFolderToken);
  const reversed=conflictingDaily();
  Object.assign(reversed.receipt,{topicDailyFolderToken:'DailyExample',reportFolderToken:known.dailyFolderToken});
  await reversed.verify();
  assert.equal(reversed.receipt.topicDailyFolderToken,known.dailyFolderToken);
  assert.deepEqual(reversed.calls,[known.dailyFolderToken,'read']);
});

for (const [label,change] of [
  ['快捷方式',f=>{f.documents.files=async()=>[{shortcut_info:{target_token:'TestAgentReport'}}];}],
  ['实际父目录不符',f=>{f.documents.files=async()=>[{token:'TestAgentReport',parent_token:'another'}];}],
  ['正文为空',f=>{f.documents.read=async()=>({content:'  '});}],
  ['无法确认账号',f=>{f.service.binding.requireBound=async()=>({});}],
  ['读取后换绑',f=>{f.documents.read=async()=>{f.service.binding.requireBound=async()=>({openId:'another'});return {content:'报告'};};}],
  ['读取时目录变更',f=>{f.documents.read=async()=>{f.task.topicLibrary.dailyFolderToken='moved';return {content:'报告'};};}],
  ['缺少已确认目录',f=>{delete f.task.topicLibrary.dailyFolderToken;}],
  ['上级目录冲突',f=>{f.receipt.topicRootFolderToken='other';}],
  ['两个字段都不匹配',f=>{f.receipt.topicDailyFolderToken='other';}],
  ['没有读回能力',f=>{delete f.service.queuedSaves;}],
  ['权限不足',f=>{f.documents.files=async()=>{throw Object.assign(new Error('拒绝'),{status:403});};}],
  ['目录查询持续失败',f=>{f.documents.files=async()=>{throw new Error('临时查询错误');};}],
]) test('目录纠错拒绝'+label+'，保留原始回执',async()=>{
  const f=conflictingDaily();
  change(f);
  const before={...f.receipt};
  await assert.rejects(f.verify);
  assert.deepEqual(f.receipt,before);
  if(label==='权限不足')assert.deepEqual(f.waits,[]);
  if(label==='目录查询持续失败')assert.deepEqual(f.waits,[1200,3000,6000]);
});

test('同一个不可用模型不盲重试，明确验证只恢复原任务一次',async t=>{
  const f=await setup(t);
  const fail=()=>f.host.emit(f.current().nativeSessionId,'turn/end',
    {kind:'error',error:{status:502,message:'502 {"error":{"code":"model_not_found"}} PRIVATE'}});
  fail();
  await until(()=>!f.service.active.size);
  const id=f.current().id, meta=f.service.store.terminal(f.meta.id);
  assert.equal(meta.modelErrorSource,'provider_code');
  assert.equal(meta.modelHttpStatus,502);
  assert.equal(f.current().reportRetry.state,'model_missing');
  assert.throws(()=>f.service.retry(id,'research'),{code:'MODEL_CHECK_REQUIRED'});
  assert.equal(f.messages.length,1);
  f.service.retry(id,'research',{verifyModel:true});
  await until(()=>f.messages.length===2);
  assert.equal(f.current().retrySource,'model_check');
  assert.equal(f.current().retryModelSwitched,false);
  assert.equal(f.current().id,id);
  fail();
  await until(()=>!f.service.active.size);
  assert.throws(()=>f.service.retry(id,'research'),{code:'MODEL_CHECK_REQUIRED'});
  assert.equal(f.messages.length,2);
  f.service.store.saveSetting('workbench-model',{revision:'new-route'});
  f.service.retry(id,'research');
  await until(()=>f.messages.length===3);
  assert.equal(f.current().retryModelSwitched,true);
  fail();
  await until(()=>!f.service.active.size);
});

for (const daily of [false,true]) test('独立主题追踪目录是唯一写入起点，仍校验回执和实际文档目录：'+(daily?'日报':'总报'),async t=>{
  const f=await setup(t,{daily,locations:{topics:{token:'External',url:'https://example.feishu.cn/drive/folder/External'}}});
  const {context,service,meta}=f;
  assert.equal(context.飞书.根目录ID,'root');
  assert.equal(context.主题.存储起点,'上级目录ID');
  assert.equal(context.主题.上级目录ID,'External');
  assert.equal(context.飞书.同用途默认目录.主题追踪,undefined);
  assert.deepEqual(context.主题.存储位置,[f.input.topic.question,...(daily?['日报']:[])]);
  const {receipt,context:en}=handoffContext({...f.current(),reportLanguage:'en'},meta,service.store);
  assert.equal(receipt.folderToken,'root');
  assert.equal(receipt.topicRootFolderToken,'External');
  assert.deepEqual(en.主题.存储位置,[f.input.topic.question,...(daily?['Daily Reports']:[])]);
  const wrong={...receipt,topicRootFolderToken:'default',topicFolderToken:'subject',topicDailyFolderToken:daily?'daily':undefined,url};
  await assert.rejects(verifyHandoff(service,f.current(),meta,wrong),/指定存储位置/);
  assert.deepEqual(f.calls,[]);
  f.write({topicRootFolderToken:'External',...(daily?{topicDailyFolderToken:'daily',reportFolderToken:'daily'}:{})});
  f.end();
  await until(()=>!service.active.size);
  assert.equal(f.current().status,'ready',f.current().error);
  assert.ok(f.calls.some(([op,token])=>op==='list' && token===(daily?'daily':'subject')));
});
