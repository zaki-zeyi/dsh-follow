import { ScheduledRecovery } from '../server/scheduled-recovery.mjs';
import { FeishuRecovery } from '../server/feishu-recovery.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createApp } from '../server/app.mjs';
import { Store } from '../server/store.mjs';
import { ResearchService } from '../server/service.mjs';
import { DocumentNotifications } from '../server/document-notifications.mjs';
import { WeChatNotifications } from '../server/wechat-notifications.mjs';
import { BriefingNotifications } from '../server/briefing-notifications.mjs';
import { newReceiptUrls } from '../server/new-reports.mjs';
import { documentResourceKey } from '../server/document-deletion-state.mjs';

function fixture(t){
  const store=new Store(':memory:'), s=new ResearchService(store,null,null), sent=[],wx=[];
  const app={mode:'custom',profile:'profile',appId:'cli_app',ownerOpenId:'ou_owner'};
  const root={rootName:'测试',folderToken:'root'};
  const links=['One','Two','Old','Main'].map(id=>'https://example.feishu.cn/docx/'+id);
  const companies=links.slice(0,3).map((url,i)=>({name:'公司'+i,url}));
  const task={id:randomUUID(),status:'ready',direction:'公司追踪',industry:{companies:companies.map(c=>c.name)},createdAt:new Date().toISOString(),
    wechatGeneration:'wx',feishuApp:app,feishuRoot:root,notificationRecipient:app.ownerOpenId,notificationApp:app,
    industryLibrary:{companies:[companies[2]]},publication:{status:'published',target:'feishu',url:links[0],companies}};
  const state={app,fail:null};
  s.feishuSettings=()=>root;
  s.binding={applicationSnapshot:()=>state.app,json:async args=>{
    if(args[0]==='auth')return {appId:app.appId,identities:{user:{available:true,verified:true,openId:app.ownerOpenId},bot:{available:true,verified:true}}};
    const text=args[args.indexOf('--text')+1],key=args[args.indexOf('--idempotency-key')+1];
    sent.push({text,key,recipient:args[args.indexOf('--user-id')+1]});
    if(state.fail && text.includes(state.fail)) return {ok:false,error:{code:429,message:'Too many requests'}};
    return {ok:true,data:{message_id:'om_test'}};
  }};
  s.wechatNotifications=new WeChatNotifications(s,{generation:task.wechatGeneration,hasContext:true,canSend:id=>id===task.wechatGeneration,send:async(_,text)=>{wx.push(text);return true;}});
  s.documentNotifications=new DocumentNotifications(s);
  s.notifications=new BriefingNotifications(s);
  t.after(async()=>{await s.close();store.close();});
  const register=()=>{
    task.newReportUrls=newReceiptUrls(store,{...task,publication:{status:'pending'}},task.publication);
    s.markReportNotificationPending(task);store.save(task);
  };
  return {s,task,links,sent,wx,state,register,store};
}

test('公司档案按新增链接分别双端推送，同批部分失败时独立补发且不重复已发送项',async t=>{
  const {s,task,links,sent,wx,state,register}=fixture(t);
  state.fail=links[1];register();
  await s.notifyReportCompletion(task);
  const rows=s.wechatNotifications.statuses(links);
  assert.deepEqual(rows.map(r=>[r.feishu,r.wechat]),[['sent','sent'],['failed','sent']]);
  assert.equal(rows[1].feishuTaskId,task.id);
  assert.equal(rows[1].feishuDetail.code,'429');
  assert.equal(sent.length,2);assert.equal(wx.length,2);
  assert.notEqual(sent[0].key,sent[1].key);
  state.fail=null;
  const send=()=>s.documentNotifications.send(task.id,links[1]);
  await Promise.all([send(),send()]);
  await s.notifyReportCompletion(task);
  assert.equal(sent.length,3);assert.equal(wx.length,2);
  assert.equal(sent[2].key,sent[1].key);
  assert.ok(sent.every(x=>x.recipient==='ou_owner'&&!x.text.includes(links[2])));
  assert.equal(s.wechatNotifications.statuses([links[1]])[0].feishu,'sent');
});

test('日报主文档和同批新档案都发到两端，已有档案、索引和原始材料不通知',async t=>{
  const {s,task,links,sent,wx,register}=fixture(t);
  delete task.industry;task.briefing={kind:'daily',window:{display:'今天'}};
  task.publication.url=links[3];task.publication.manifestUrl=links[3]+'Index';register();
  await s.notifyReportCompletion(task);
  const expected=[links[0],links[1],links[3]].sort();
  for(const list of [wx,sent.map(m=>m.text)])assert.deepEqual(list.map(v=>v.split('\n').at(-1)).sort(),expected);
});

test('未登记的旧档案不自动发送，飞书补发核验原账号、链接和删除状态',async t=>{
  const {s,task,links,sent,state,store}=fixture(t);
  store.save(task);await s.documentNotifications.resume(task);
  assert.equal(sent.length,0);
  const send=url=>s.documentNotifications.send(task.id,url);
  await assert.rejects(send(links[3]));
  state.app={...task.feishuApp,ownerOpenId:'ou_other'};
  await assert.rejects(send(links[0]));
  state.app=task.feishuApp;
  store.saveSetting(documentResourceKey(task.feishuRoot,task.feishuApp,links[0]),'deleted');
  store.saveSetting('deleted',{status:'deleted'});
  await assert.rejects(send(links[0]));
  assert.equal(sent.length,0);
  await send(links[1]);
  assert.equal(sent.length,1);
});

test('飞书补发接口只接收任务和原链接，不能指定收件人或自定义消息',async t=>{
  const {s,store,task,links,sent}=fixture(t);
  store.save(task);
  const server=createApp(s).listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  try {
    const send=extra=>fetch('http://127.0.0.1:'+server.address().port+'/api/notifications/feishu-document',{
      method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:task.id,url:links[0],...extra})});
    assert.equal((await send({recipient:'ou_other',text:'test'})).status,400);
    assert.equal((await send({url:links[3]})).status,409);
    assert.deepEqual(await (await send()).json(),{ok:true});
    assert.deepEqual(await (await send()).json(),{ok:true});
    assert.equal(sent.length,1);
    assert.equal(sent[0].recipient,'ou_owner');
  } finally { await new Promise(resolve=>server.close(resolve)); }
});

test('重试按首次执行前的档案判断新增，同一文档只推一次，跳过原档和其他任务已发布的链接',async t=>{
  const {s,task,links,sent,wx,register,store}=fixture(t);
  task.initialCompanyUrls=[links[2]+'?from=share'];
  task.industryLibrary.companies=task.publication.companies;
  store.save({...task,id:randomUUID(),publication:{status:'published',url:links[1]}});
  register();
  assert.deepEqual(task.newReportUrls,[links[0]]);
  await s.notifyReportCompletion(task);
  await s.notifyReportCompletion(task);
  assert.equal(sent.length,1);
  assert.equal(wx.length,1);
  assert.ok([sent[0].text,wx[0]].every(text=>text.includes(links[0])));
});

test('旧版重试漏发的公司档案仅开放手动补发，校验原回执、账号与链接，重复点击不重复发送',async t=>{
  const {s,task,links,sent,wx,store,state}=fixture(t);
  const dir=mkdtempSync(join(tmpdir(),'missed-company-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const terminalId=randomUUID(), requestId=randomUUID(), deliveryPath=join(dir,'delivery.json');
  task.nativeSession=true;
  task.newReportUrls=[];
  task.runs=[{terminalId,status:'failed',sessionId:'first',failedTurnSequence:1},{status:'completed'}];
  Object.assign(task.publication,{owner:'agent',folderToken:'root',libraryFolderToken:'folder',manifestUrl:links[3]});
  const receipt={...task.publication,status:'partial',requestId,companies:[task.publication.companies[0]]};
  store.saveTerminal({taskId:task.id,id:terminalId,agentHandoff:true,sessionId:'first',lastTurnReason:'completed',
    turnSequence:1,deliveryPath,deliveryRequestId:requestId});
  store.save(task);
  const rows=()=>s.wechatNotifications.statuses(links);
  writeFileSync(deliveryPath,JSON.stringify({...receipt,requestId:randomUUID()}));
  s.recover();
  assert.deepEqual(rows(),[]);
  writeFileSync(deliveryPath,JSON.stringify(receipt));
  s.recover();
  await s.wechatNotifications.recover();
  await s.notifyReportCompletion(task);
  assert.deepEqual([sent.length,wx.length],[0,0]);
  const [row]=rows();
  assert.equal(rows().length,1);
  assert.equal(row.feishuTaskId,task.id);
  assert.equal(row.feishu,'skipped');
  assert.equal(row.wechat,'skipped');
  assert.ok(row.version);
  const manual=()=>s.wechatNotifications.review(links[0],row.version,'resend');
  const feishu=()=>s.documentNotifications.send(task.id,links[0]);
  state.app={...task.feishuApp,ownerOpenId:'ou_other'};
  await assert.rejects(manual());
  await assert.rejects(feishu());
  state.app=task.feishuApp;
  await assert.rejects(s.documentNotifications.send(task.id,links[2]));
  await assert.rejects(s.wechatNotifications.review(links[0],row.version,'received'));
  s.wechatNotifications.binding.canSend=()=>false;
  await assert.rejects(manual());
  assert.deepEqual([sent.length,wx.length],[0,0]);
  s.wechatNotifications.binding.canSend=g=>g===task.wechatGeneration;
  await Promise.all([feishu(),feishu()]);
  assert.equal(rows()[0].wechat,'skipped');
  await manual();
  await assert.rejects(manual());
  s.recover();
  assert.deepEqual(rows().map(r=>[r.feishu,r.wechat]),[['sent','sent']]);
  assert.deepEqual([sent.length,wx.length],[1,1]);
});

function inspection(f) {
  const {s,task,store}=f;
  let now=Date.parse('2026-12-17T10:00:00+08:00');
  task.createdAt=new Date(now).toISOString();
  s.briefingSchedules={catchUpMissed:async()=>{}};
  function restart() {
    s.feishuRecovery=new FeishuRecovery(s,()=>now);
    s.scheduledRecovery=new ScheduledRecovery(s,()=>now);
    for (const row of store.list()) {
      s.feishuRecovery.restore(row);
      s.scheduledRecovery.track(row);
    }
  }
  restart();
  return {restart,async tick(ms=300000){
    now+=ms;
    await s.scheduledRecovery.tick();
    await s.feishuRecovery.tick();
  }};
}

test('五分钟逐文档补齐当天缺失的飞书或微信，跳过已推送、更新旧文档和跨日任务',async t=>{
  const f=fixture(t),{s,task,store,links,sent,wx}=f,{restart,tick}=inspection(f);
  task.newReportUrls=links.slice(0,2);
  store.save(task);
  await s.documentNotifications.send(task.id,links[0]);
  await s.wechatNotifications.report(task,[{title:'公司1',url:links[1]}]);
  for(const extra of [{createdAt:'2026-12-16T15:59:59Z'},{feishuRoot:{folderToken:'another'}},{newReportUrls:[]},
      {newReportUrls:undefined},{status:'interrupted'},{feishuApp:undefined},{feishuRoot:{...task.feishuRoot,locations:{library:{token:'other'}}}}]) {
    const id=randomUUID(),url=links[3]+id;
    store.save({...task,id,newReportUrls:[url],publication:{...task.publication,companies:[{name:'外部',url}]},...extra});
  }
  restart();
  await tick(299999);
  assert.equal(sent.length,1);assert.equal(wx.length,1);
  await tick(1);restart();await tick();
  assert.deepEqual(sent.map(m=>m.text.split('\n')[1]),links.slice(0,2));
  assert.deepEqual(wx.map(m=>m.split('\n')[1]),[links[1],links[0]]);
  assert.equal(s.require(task.id).status,'ready');
});

test('主报告漏发巡检不重复发送结果不确定的消息，微信断线时排队，只恢复原绑定',async t=>{
  const f=fixture(t),{s,task,store,links,sent,wx}=f,{restart,tick}=inspection(f);
  delete task.industry;
  task.analysis={companies:['甲','乙']};
  task.newReportUrls=[links[0]];
  task.publication.companies=[];
  const binding=s.wechatNotifications.binding;
  binding.generation='wx';
  binding.canSend=()=>false;
  store.save(task);restart();await tick();
  assert.equal(sent.length,1);
  assert.equal(s.wechatNotifications.statuses(links)[0].wechat,'pending');
  binding.generation='other';binding.canSend=g=>g===binding.generation;
  await tick();await s.wechatNotifications.recover();
  assert.equal(wx.length,0);
  binding.generation='wx';
  binding.send=async(g,text)=>{wx.push(text);throw Error('timeout');};
  await s.wechatNotifications.recover();
  store.save({...s.require(task.id),notification:{status:'failed',review:'unknown'}});
  restart();await tick();await tick();
  assert.equal(wx.length,1);assert.equal(sent.length,1);
  assert.equal(s.wechatNotifications.statuses(links)[0].wechat,'unknown');
  assert.equal(s.require(task.id).notification.review,'unknown');
});

test('汇总日报单独巡检当天的微信漏发，已复用、过期、无绑定快照和已送达的汇总不补发',async t=>{
  const f=fixture(t),{s,links,wx}=f,{tick}=inspection(f);
  const day={url:links[0],wechatGeneration:'wx',sent:true};
  s.topicDigest={context:()=>({scope:'s'}),days:()=>({'2026-12-17':day,'2026-12-16':{...day,url:links[1]}}),
    assertCurrent(){},tick(){},close(){}};
  await tick();await tick();
  day.reused=true;day.url=links[2];await tick();
  delete day.reused;delete day.wechatGeneration;await tick();
  assert.equal(wx.length,1);
  assert.ok(wx[0].includes(links[0]));
});
