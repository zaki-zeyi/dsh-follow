import test from 'node:test';
import assert from 'node:assert/strict';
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
  s.wechatNotifications=new WeChatNotifications(s,{canSend:()=>true,send:async(_,text)=>{wx.push(text);return true;}});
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
