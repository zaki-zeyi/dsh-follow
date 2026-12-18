import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Store } from '../server/store.mjs';
import { ResearchService } from '../server/service.mjs';
import { FeishuRecovery } from '../server/feishu-recovery.mjs';
import { BriefingNotifications } from '../server/briefing-notifications.mjs';
import { InternalMaterialNotifications } from '../server/internal-notifications.mjs';
import { DocumentNotifications } from '../server/document-notifications.mjs';
import { WeChatNotifications } from '../server/wechat-notifications.mjs';
import { documentResourceKey } from '../server/document-deletion-state.mjs';

const app = {mode:'custom',appId:'cli_abc',profile:'current',ownerOpenId:'ou_owner'};
const root = {folderToken:'folder'};
const sender = {id:app.appId,sender_type:'app'};
const url = 'https://example.feishu.cn/docx/Current';
const other = 'https://example.feishu.cn/docx/Other';
const message = content => ({message_id:'om_receipt',chat_id:'oc_direct',sender,msg_type:'text',deleted:false,content});

function fixture(t,kind={topic:{topicId:'T',question:'专题',window:{display:'昨天'}}},extra={}) {
  const store=new Store(':memory:'),s=new ResearchService(store,null,null);
  const task={id:randomUUID(),createdAt:new Date().toISOString(),status:'ready',direction:'稿件',
    ...kind,feishuApp:app,feishuRoot:root,notificationRecipient:app.ownerOpenId,notificationApp:app,
    dailyRecovery:{attempts:2},publication:{url,target:'feishu',status:'published',...extra}};
  const fake = {now:Date.parse('2026-12-17T02:50:00Z'),sends:[],reads:[],app,history:{messages:[],has_more:false},fail:'refused'};
  s.feishuSettings=()=>root;
  s.binding={
    applicationSnapshot:()=>fake.app,
    requireBound:async()=>({openId:app.ownerOpenId}),
    async json(args) {
      if (args[0]==='auth') return {appId:app.appId,identities:{
        user:{openId:app.ownerOpenId,available:!fake.unauthorized,verified:true},bot:{available:true,verified:true}}};
      assert.equal(args[args.indexOf('--as')+1],'bot');
      if(args[1]==='+messages-mget') {
        fake.reads.push('anchor');
        return {ok:true,data:{messages:[{...message(''),message_id:'om_previous'}]}};
      }
      if(args[1]==='+chat-messages-list'){
        fake.reads.push(args[args.indexOf('--chat-id')+1]);
        if(fake.history===null) throw Error('forbidden');
        return {ok:true,data:fake.history};
      }
      assert.equal(args[1],'+messages-send');
      const text=args[args.indexOf('--text')+1];
      fake.sends.push({text,key:args[args.indexOf('--idempotency-key')+1]});
      if(fake.fail==='timeout') throw Object.assign(Error('Command failed'),{killed:true});
      if(fake.fail==='refused' && text.includes(url)) throw Object.assign(Error('no route'),{code:'ECONNREFUSED'});
      if(fake.fail==='rate') return {ok:false,error:{code:230020,message:'private detail'}};
      return {ok:true,data:{message_id:'om_sent',chat_id:'oc_direct'}};
    }
  };
  s.notifications=new BriefingNotifications(s);
  s.internalNotifications=new InternalMaterialNotifications(s);
  s.documentNotifications=new DocumentNotifications(s);
  s.wechatNotifications=new WeChatNotifications(s,{canSend:()=>false});
  const reset=()=>{s.feishuRecovery=new FeishuRecovery(s,()=>fake.now);};
  reset();
  s.markReportNotificationPending(task);store.save(task);
  t.after(async()=>{await s.close();store.close();});
  return {fake,s,task,store,reset,get:()=>store.get(task.id).notification,
    advance:async ms=>{fake.now+=ms;await s.feishuRecovery.tick();},
    anchor:()=>s.feishuRecovery.receipts.remember({status:'sent',recipient:app.ownerOpenId,appId:app.appId,messageId:'om_previous'})};
}

test('通知按 30/120/600 秒退避，跨重启累计三次，与调研重试和微信推送独立',async t=>{
  const {fake,s,store,task,get,reset,advance}=fixture(t);
  fake.fail='rate';
  await s.notifyReportCompletion(task);
  assert.equal(get().diagnostic.code,'230020');
  assert.doesNotMatch(JSON.stringify(get()),/private detail/);
  for(const [index,delay] of [30_000,120_000,600_000].entries()) {
    assert.equal(get().retryCount,index);
    assert.equal(get().retryAt,fake.now+delay);
    reset();s.recover();await s.feishuRecovery.tick();
    await advance(delay-1);
    assert.equal(fake.sends.length,index+1);
    await Promise.all([advance(1),s.feishuRecovery.tick(),s.feishuRecovery.tick()]);
  }
  reset();s.recover();await advance(1_000_000);
  assert.equal(get().retryCount,3);
  assert.equal(get().retryAt,undefined);
  assert.equal(fake.sends.length,4);
  assert.equal(new Set(fake.sends.map(m=>m.key)).size,1);
  assert.deepEqual(store.get(task.id).dailyRecovery,{attempts:2});
  assert.equal(store.get(task.id).status,'ready');
  assert.equal(s.wechatNotifications.statuses([url])[0].feishuDetail.retryCount,3);
  assert.equal(store.runtimeLogs({}).filter(r=>r.event==='feishu.notification.failed').length,4);
});

for(const kind of [
  {topic:{question:'初始总报',topicId:'T'}}, {briefing:{kind:'daily',window:{display:'昨天'}}},
  {briefing:{kind:'weekly',window:{display:'上周'}}}, {analysis:{companies:['A','B']}},
  {internal:{sourceLabel:'访谈',source:'https://example.org/'}},
]) test('可恢复的飞书通知 '+JSON.stringify(kind),async t=>{
  const {fake,s,task,get,advance}=fixture(t,kind);
  await s.notifyReportCompletion(task);
  assert.equal(get().diagnostic.code,'ECONNREFUSED');
  fake.fail=null;
  await advance(30_000);
  assert.equal(get().status,'sent');
  assert.equal(get().retryCount,1);
  assert.equal(get().lastFailure.code,'ECONNREFUSED');
  assert.deepEqual(fake.sends[0],fake.sends[1]);
});

test('发送超时按原账号的机器人私聊和完整链接确认已送达，不重复推送',async t=>{
  const {fake,s,task,anchor,get,advance}=fixture(t);
  anchor();
  fake.fail='timeout';
  await s.notifyReportCompletion(task);
  assert.equal(get().review,'checking');
  assert.equal(get().diagnostic.code,'TIMEOUT');
  fake.history.messages=[message('标题\n'+url+'?from=app')];
  await advance(30_000);
  assert.equal(get().status,'sent');
  assert.equal(get().verified,true);
  assert.equal(get().messageId,'om_receipt');
  assert.equal(get().retryCount,0);
  assert.deepEqual(fake.reads,['anchor','oc_direct']);
  assert.equal(fake.sends.length,1);
});

test('会话核对跳过用户转发、相似链接，确认缺失后仅补发一次',async t=>{
  const {fake,s,task,anchor,get,advance}=fixture(t);
  anchor();fake.fail='timeout';
  await s.notifyReportCompletion(task);
  fake.fail=null;
  fake.history.messages=[{...message(url),sender:{sender_type:'user',id:'ou_owner'}},message(url+'Extra')];
  await advance(30_000);
  assert.equal(fake.sends.length,2);
  assert.equal(get().status,'sent');
  assert.equal(get().retryCount,1);
  assert.equal(fake.sends[0].key,fake.sends[1].key);
});

for(const reason of ['无原会话','权限不足','分页不全','错误会话']) test('无法确认时停止自动发送 '+reason,async t=>{
  const {fake,s,task,anchor,get,advance,reset}=fixture(t);
  if(reason!=='无原会话') anchor();
  if(reason==='权限不足') fake.history=null;
  if(reason==='分页不全') fake.history.has_more=true;
  if(reason==='错误会话') fake.history.messages=[{...message(url),chat_id:'oc_other'}];
  fake.fail='timeout';
  await s.notifyReportCompletion(task);await advance(30_000);
  assert.equal(get().review,'unknown');
  assert.equal(get().retryAt,undefined);
  reset();s.recover();await advance(1_000_000);
  assert.equal(fake.sends.length,1);
});

test('同批公司档案只重发失败链接，切换账号、删除与重启不误发',async t=>{
  const {fake,s,store,task,reset,advance}=fixture(t,{industry:{companies:['A','B']}},{
    companies:[{name:'A',url},{name:'B',url:other}]});
  await s.notifyReportCompletion(task);
  assert.equal(fake.sends.length,2);
  reset();s.recover();fake.app={...app,ownerOpenId:'ou_other'};
  fake.fail=null;await advance(30_000);
  assert.equal(fake.sends.length,2);
  fake.app=app;
  const key=documentResourceKey(root,app,url);
  store.saveSetting(key,{status:'deleting'});await advance(15_000);
  assert.equal(fake.sends.length,2);
  store.deleteSetting(key);await s.feishuRecovery.tick(true);
  assert.equal(fake.sends.length,3);
  assert.equal(fake.sends[0].key,fake.sends[2].key);
  assert.equal(s.documentNotifications.status(task.id,url),'sent');
});

test('飞书重新验证后检查待发送记录，重复唤醒不重复推送',async t=>{
  const {fake,s,get}=fixture(t);
  fake.unauthorized=true;fake.fail=null;
  await s.feishuRecovery.tick();
  assert.equal(fake.sends.length,0);
  fake.unauthorized=false;
  await Promise.all([s.feishuRecovery.tick(true),s.feishuRecovery.tick(true)]);
  assert.equal(get().status,'sent');
  assert.equal(fake.sends.length,1);
});

test('重启时先核对未完成发送，手动点击不能抢在核对之前重复发送',async t=>{
  const {fake,s,task,store,anchor,get,advance}=fixture(t);
  task.notification={status:'sending',attemptedAt:new Date(fake.now).toISOString(),
    appId:app.appId,recipient:app.ownerOpenId,idempotencyKey:task.id,retryCount:2};
  store.save(task);
  anchor();
  s.recover();
  await s.notifications.send(task.id,{currentUser:true});
  assert.equal(fake.sends.length,0);
  fake.history.messages=[message(url)];
  await advance(30_000);
  assert.equal(get().status,'sent');
  assert.equal(get().retryCount,2);
  assert.equal(fake.sends.length,0);
});

test('通知的多个资料链接只匹配一部分时不能重复发送整条消息',async t=>{
  const {fake,s,task,anchor,get,advance}=fixture(t,{internal:{sourceLabel:'访谈',source:'https://example.org/'}},{minutesUrl:other});
  anchor();fake.fail='timeout';
  await s.notifyReportCompletion(task);
  fake.history.messages=[message(url)];
  await advance(30_000);
  assert.equal(get().review,'unknown');
  assert.equal(fake.sends.length,1);
});

test('飞书断网和授权中断不扣补发次数，恢复后只执行应到的那一次',async t=>{
  const {fake,s,task,get,advance,reset}=fixture(t);
  fake.fail='rate';
  await s.notifyReportCompletion(task);
  const online=s.binding.json;
  s.binding.json=async args=>{
    if(args[0]==='auth') throw Object.assign(new Error(),{code:'ENETUNREACH'});
    return online(args);
  };
  await advance(30_000);
  assert.equal(get().paused,'network');
  assert.equal(get().retryCount,0);
  s.binding.json=online;
  fake.unauthorized=true;
  reset();s.recover();await s.feishuRecovery.tick();
  await advance(60_000);
  assert.equal(get().paused,'authorization');
  assert.equal(get().retryCount,0);
  assert.equal(fake.sends.length,1);
  fake.unauthorized=false;fake.fail=null;
  await s.feishuRecovery.tick(true);
  assert.equal(get().status,'sent');
  assert.equal(get().retryCount,1);
  assert.equal(fake.sends.length,2);
});

test('首发前已确认离线，恢复后仍有三次补发机会',async t=>{
  const {s,fake,get,task}=fixture(t);
  s.offline=()=>true;
  await s.notifyReportCompletion(task);
  assert.equal(get().paused,'network');
  assert.equal(fake.sends.length,0);
  s.offline=()=>false;
  await s.feishuRecovery.tick(true);
  assert.equal(get().retryCount,0);
  assert.equal(get().retryAt,fake.now+30_000);
});
