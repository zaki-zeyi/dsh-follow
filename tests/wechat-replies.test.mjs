import test from 'node:test';
import assert from 'node:assert/strict';
import { WeChatChat } from '../server/wechat-chat.mjs';
import { splitWeChatReply, nativeReplyRecovery } from '../server/wechat-replies.mjs';

const message = (id,text) => ({message_id:id,item_list:[{type:1,text_item:{text}}]});
const long = ['甲','乙','丙'].map(char=>char.repeat(1200)).join('\n\n');
function verifySplit(text) {
  const parts = splitWeChatReply(text);
  const merged = parts.map((part,i)=>{
    assert.ok(part.length <= 1800 && part.isWellFormed());
    const header = '（'+(i+1)+'/'+parts.length+'）\n';
    assert.ok(part.startsWith(header));
    return part.slice(header.length);
  });
  assert.equal(merged.join(''),text);
  return merged;
}

test('微信长回复含段号每段最多 1800，原文不丢不重，整段、表格换行和超长单行',()=>{
  for (const text of ['你好','甲'.repeat(1800)]) assert.deepEqual(splitWeChatReply(text),[text]);
  const paragraph = '介绍'.repeat(700)+'\n\n';
  const reply = paragraph + '登临科技'.padEnd(2547-paragraph.length,'文');
  assert.deepEqual(verifySplit(reply),[paragraph,reply.slice(paragraph.length)]);
  assert.deepEqual(verifySplit(long).map(s=>s.length),[1202,1202,1200]);
  assert.ok(verifySplit('| 表格字段 | 数值 |\r\n'.repeat(300)).slice(0,-1).every(part=>part.endsWith('\r\n')));
  for (const n of [1801,3588,3589,16146,16147,180000]) verifySplit('字'.repeat(n));
  const prefix = 'x'.repeat(1793);
  for (const word of ['🧑‍🔬','😀','🇨🇳','e\u0301','\r\n']) {
    assert.deepEqual(verifySplit(prefix+word+'字'.repeat(20)),[prefix,word+'字'.repeat(20)]);
  }
  verifySplit('😀'+'\u0301'.repeat(1900));
});

test('同一路由按序分段，短回复不加序号，后续私聊不会插入，原始完整回答传给兼容模式',async()=>{
  const out=[],asks=[];
  const chat=new WeChatChat(async (text,{history})=>{
    asks.push([text,history]);
    return text==='追问'?'回答':long;
  },async (context,text)=>{out.push([context,text]);return true;},new AbortController().signal);
  chat.receive(message(1,'长回复'),'first');
  chat.receive(message(1,'重复事件'),'ignored');
  chat.receive(message(2,'追问'),'second');
  await chat.settle();
  assert.deepEqual(out,[...splitWeChatReply(long).map(s=>['first',s]),['second','回答']]);
  assert.deepEqual(asks,[['长回复',[]],['追问',[{user:'长回复',reply:long}]]]);
  assert.equal(chat.replies.status,undefined);
});

test('拒收时不越过失败段，补发只用当前私聊路由，同一条补发指令只处理一次',async()=>{
  let asks=0;
  const sent=[],parts=splitWeChatReply(long);
  const chat=new WeChatChat(async()=>{asks++;return long;},async (route,text,fail)=>{
    sent.push([route,text]);
    if(sent.length===2){fail({rejected:true,errcode:-2});return false;}
    return true;
  },new AbortController().signal);
  chat.receive(message(1,'查一下'),'old');
  await chat.settle();
  assert.deepEqual(chat.replies.status,{sent:1,total:3,uncertain:false});
  assert.deepEqual(sent,[['old',parts[0]],['old',parts[1]]]);
  chat.receive(message(2,'补发剩余'),'new');
  chat.receive(message(2,'补发剩余'),'duplicate');
  await chat.settle();
  assert.deepEqual(sent.slice(2),[['new',parts[1]],['new',parts[2]]]);
  assert.equal(chat.replies.status,undefined);
  chat.receive(message(3,'补发剩余'),'third');
  await chat.settle();
  assert.match(sent[4][1],/没有待补发/);
  assert.equal(asks,1);
});

test('结果不明先核对，不能跳过未发段，确认已收到的段不重复发',async()=>{
  const sent=[],parts=splitWeChatReply(long);
  const chat=new WeChatChat(async()=>long,async (_,text)=>{
    sent.push(text);
    if (sent.length===2) throw new Error('timeout');
    return true;
  },new AbortController().signal);
  for (const [i,text] of ['查询','补发剩余','补发剩余 3','补发剩余 2'].entries()) {
    chat.receive(message(i,text),'owner');
    await chat.settle();
  }
  assert.match(sent[2],/补发剩余 1.*补发剩余 2/);
  assert.equal(sent[3],sent[2]);
  assert.deepEqual(sent.filter(s=>s.startsWith('（')),parts);
  assert.equal(chat.replies.status,undefined);
});

test('换绑或关闭时停止剩余段，另一微信账号不能读取缓存，进度不存私聊内容',async()=>{
  let saved,reads=0;
  const store={setting:()=>saved,saveSetting:(_,v)=>{saved=v;},deleteSetting:()=>{saved=null;}};
  const controller=new AbortController();
  const host={sessionPersistence:{async open(){reads++;throw Error('unexpected');}}};
  const ask=async (_,options)=>{options.onAnswer({sessionId:'private',seq:32},long);return long;};
  const sent=[];
  const chat=new WeChatChat(ask,async (_,text)=>{sent.push(text);controller.abort();return true;},
    controller.signal,nativeReplyRecovery(host,store,id=>id==='private'));
  chat.receive(message(1,'原始问题'),'route-token');
  await chat.settle();
  assert.equal(sent.length,1);
  assert.equal(saved[0].uncertain,true);
  assert.doesNotMatch(JSON.stringify(saved),/原始问题|route-token|甲|乙|丙/);
  const other=new WeChatChat(ask,async (_,text)=>{sent.push(text);return true;},
    new AbortController().signal,nativeReplyRecovery(host,store,()=>false));
  other.receive(message(2,'补发剩余'),'new');
  await other.settle();
  assert.equal(reads,0);
  assert.match(sent.at(-1),/没有待补发/);
});

test('重启后仅按原会话消息序号和校验值读取，内容变化时不误发',async()=>{
  let saved,closed=0;
  const store={setting:()=>saved,saveSetting:(_,v)=>{saved=v;},deleteSetting:()=>{saved=null;}};
  const host={sessionPersistence:{async open(){return {
    read:async()=>({events:[{seq:5,type:'assistant/message',data:{message:{content:[{type:'text',text:long.replace('甲','丁')}]}}}]}),
    close:async()=>{closed++;},
  };}}};
  const recovery=nativeReplyRecovery(host,store,()=>true);
  const first=new WeChatChat(async(_,{onAnswer})=>{onAnswer({sessionId:'original',seq:5},long);return long;},
    async()=>false,new AbortController().signal,recovery);
  first.receive(message(1,'查询'),'route');
  await first.settle();
  const sent=[];
  const next=new WeChatChat(async()=>long,async(_,text)=>sent.push(text),new AbortController().signal,recovery);
  next.receive(message(2,'补发剩余'),'new');
  await next.settle();
  assert.equal(sent.length,1);
  assert.match(sent[0],/无法核对原回复/);
  assert.equal(closed,1);
});
