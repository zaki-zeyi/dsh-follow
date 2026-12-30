import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeImChat } from '../server/native-im-chat.mjs';
import { defineNativeImChannel } from '../server/native-im-preset.mjs';
import { recentConversation, withHistory } from '../server/native-im-history.mjs';

const text = value => ({ type: 'text', text: value });
const row = (type, data) => ({ type: 'event', event: { type, data } });
function pair(turn, question, reply, outcome = 'completed') {
  return [
    row('turn/start', {turn}),
    row('user/message', {source: {kind:'user'}, content:[text(question)]}),
    row('tool/result', {turn, content:[text('non-public result')]}),
    row('assistant/message', {turn, message:{content:[{type:'thinking', text:'private'},text(reply)]}}),
    row('turn/end', {turn, reason:{kind:outcome}}),
  ];
}

test('接续只取最近已完成的问答，不复制工具、思考、确认码、失败或混合轮次', async () => {
  const records = Array.from({length:8}, (_, i) => pair(i, 'q'+i, 'a'+i)).flat();
  const interrupted = pair(11, 'bad', 'private');
  interrupted.at(-2).event.data.interrupted = true;
  const mixed = pair(12, 'bad', 'bad');
  mixed.splice(2, 0, mixed[1]);
  records.push(...pair(8,'123456','private'), ...pair(9,'（已输入飞书确认码）','private'),
    ...pair(10,'failed','private','error'), ...interrupted, ...mixed, ...pair(13,'pending','bad').slice(0,-1));
  const history = await recentConversation({ events:async () => ({records}) }, 'old');
  assert.deepEqual(history, Array.from({length:6}, (_, i) => ({user:'q'+(i+2),assistant:'a'+(i+2)})));
  const long = await recentConversation({ events:async () => ({records:
    Array.from({length:6}, (_, i) => pair(i, 'q'+i, '长'.repeat(20000))).flat()}) }, 'old');
  assert.ok(JSON.stringify(long).length <= 6000);
  assert.equal(long.at(-1).user, 'q5');
  assert.equal(withHistory('新问题', []), '新问题');
});

function setup(t, channel, previousScope = 'active') {
  const definition = defineNativeImChannel({ channel, title:channel, label:channel,
    localPrompt:'desktop', basePrompt:channel, bridgePrompt:()=>'chat' });
  const original = definition.makeSessionId();
  const workspace = { id:'work', path:'/private', sessionIds:[original] };
  const record = { id: original, scope: previousScope, workspaceId:workspace.id, pinnedByWorkbench:true };
  let saved = record, scope = 'active', reads = 0;
  const history = pair(1, '旧问题', '旧答案');
  const headers = new Map([[original,{ id:original, cwd:workspace.path, agentPreset:definition.legacyPreset }]]);
  const messages = [], pinned = new Set([original]), agents = new Map(), listeners = new Map();
  const host = {
    agents: { list: () => [{id:'ordinary',session:{header:{agentPreset:'standard'}}}], get:id=>agents.get(id) },
    agentPresets: {
      definitions:new Map([['standard',{}]]), composedPreset:()=> 'standard',
      presetForSession:session=>session.header.agentPreset,
      async acquireScope(id) {
        assert.equal(id, 'standard');
        return {key:'revision', async [Symbol.asyncDispose]() {}};
      },
    },
    on(name, fn) { listeners.set(name,fn); return () => listeners.delete(name); },
    sessionPersistence:{stat:async id=>({header:headers.get(id)})},
    workspaceRegistry: {pinSession:id=>pinned.add(id), unpinSession:id=>pinned.delete(id)},
    sessionController:{
      async events({address}) {
        reads++;
        assert.deepEqual(address,{kind:'session',sessionId:original});
        return {records:history};
      },
      async create({sessionId:id,agentPreset,workspaceId}) {
        assert.equal(agentPreset,'standard');
        assert.equal(workspaceId,workspace.id);
        const header = {id, agentPreset, cwd:workspace.path};
        const hooks = new Map();
        const session = {id, header, inheritedEventCount:0};
        const agent = {
          id, session, inbox:{nextTurn:[], nextStep:[], remove(){}}, cancel(){},
          ctx: {
            tools:{register(){}}, systemPrompt:{section(){}}, effect(){},
            on(name,fn) {
              hooks.set(name,[...hooks.get(name)??[],fn]);
              return () => hooks.set(name,hooks.get(name).filter(item=>item!==fn));
            },
          },
          followup(input) {
            messages.push(input.content[0].text);
            const turn=messages.length;
            for (const fn of hooks.get('agent/inbox/claimed')) fn({agent,message:input,turn});
            const emit = (type, data) => listeners.get('session/event')(session,{type,data:{turn,...data}});
            emit('turn/start',{});
            emit('user/message',input);
            emit('assistant/message',{message:{content:[text('reply')]}});
            emit('turn/end',{reason:{kind:'completed'}});
          },
        };
        headers.set(id,header);
        agents.set(id, agent);
        workspace.sessionIds.push(id);
        await listeners.get('agent/created')({agent});
        return {sessionId:id,agentPreset};
      },
      async rename(){},
      async resolveAgent(id) { assert.notEqual(id,original); return {agent:agents.get(id)}; },
    },
  };
  const start = async () => {
    const chat = await createNativeImChat(host, {
      definition, setting:channel, activeScope:()=>scope,
      nativeSessions:{workspace:async()=>workspace,workspaceState:()=>workspace},
      store:{setting:()=>saved, saveSetting:(_, value)=>{ saved=value; }},
    });
    t.after(()=>chat.close());
    return chat;
  };
  return {host, start, messages, original, pinned, workspace, record, header:headers.get(original),
    changeAccount:()=>{scope='another';}, reads:()=>reads, saved:()=>saved};
}

const ask = (chat, message) => chat.ask(message,{scope:'active',signal:new AbortController().signal,isCurrent:()=>true});

for (const channel of ['feishu','wechat']) {
  test(channel+' 首次来信才接续，同一账号并发来信只创建一次标准会话，历史不重放', async t => {
    const f = setup(t,channel);
    const chat = await f.start();
    await chat.pinCurrent();
    assert.equal(f.reads(),0);
    assert.deepEqual(await Promise.all([ask(chat,'追问'),ask(chat,'继续')]), ['reply','reply']);
    assert.equal(f.reads(),1);
    assert.match(f.messages[0],/旧问题.*旧答案/s);
    assert.ok(f.messages[0].endsWith('追问'));
    assert.equal(f.messages[1],'继续');
    const record=f.saved();
    assert.equal(record.previousSessionId,f.original);
    assert.deepEqual(f.workspace.sessionIds,[f.original,record.id]);
    assert.deepEqual([...f.pinned],[record.id]);
    assert.doesNotMatch(JSON.stringify(record),/旧问题|旧答案/);
    assert.equal(chat.ownsSession(f.original),false);
    assert.equal(chat.ownsReplySource(f.original),true);
    f.changeAccount();
    assert.equal(chat.ownsReplySource(f.original),false);
    assert.equal(chat.ownsSession(record.id),false);
  });
  test(channel+' 换绑不给新账号带入旧记录', async t => {
    const f=setup(t,channel,'old');
    await ask(await f.start(),'新用户');
    assert.equal(f.reads(),0);
    assert.deepEqual(f.messages,['新用户']);
    assert.equal(f.saved().previousSessionId,undefined);
    assert.ok(f.pinned.has(f.original));
  });
}

test('跨目录、派生会话、其他模式、非本工作区均不能读历史或改绑', async t => {
  for (const invalid of [{cwd:'/another'}, {isSeeded:true}, {agentPreset:'dsh-follow-wechat-chat'}, null]) {
    const f=setup(t,'feishu');
    if (invalid) Object.assign(f.header,invalid);
    else f.workspace.sessionIds=[];
    await assert.rejects(ask(await f.start(),'test'), /Invalid/);
    assert.equal(f.reads(),0);
    assert.equal(f.saved(),f.record);
    assert.deepEqual(f.messages,[]);
  }
});

test('读取过程中换绑则停止接续，不替换旧记录', async t => {
  const f=setup(t,'wechat');
  f.host.sessionController.events=async () => { f.changeAccount(); return {records:pair(1,'旧消息','旧回答')}; };
  await assert.rejects(ask(await f.start(),'test'),/binding changed/);
  assert.equal(f.saved(),f.record);
  assert.deepEqual(f.messages,[]);
});

test('新绑定落盘后首条消息尚未进入 DSH，重启后接着用空白标准会话', async t => {
  const f=setup(t,'wechat');
  const create=f.host.sessionController.create;
  f.host.sessionController.create=async request=>{
    const result=await create(request);
    const agent=f.host.agents.get(result.sessionId);
    const followup=agent.followup;
    agent.followup=input=>{ agent.followup=followup; throw new Error('stopped before admission'); };
    return result;
  };
  const chat=await f.start();
  await assert.rejects(ask(chat,'第一条'),/stopped before admission/);
  const id=f.saved().id;
  f.host.agents.turnBoundaryOf=()=>({lastTurn:0});
  await ask(chat,'下一条');
  assert.equal(f.saved().id,id);
  assert.equal(f.messages.length,1);
  assert.match(f.messages[0],/旧问题.*旧答案.*下一条/s);
  assert.doesNotMatch(f.messages[0],/第一条/);
});

test('飞书标准模式不可用只隔离对应会话，工作台和微信保留，关闭后撤销拦截',async t=>{
  const {startRuntime}=await import('../server/runtime.mjs');
  const {mockHost}=await import('./fixtures/fake-native-host.mjs');
  const {mkdtempSync,rmSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const dir=mkdtempSync(join(tmpdir(),'chat-recovery-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const host=mockHost(), guards=new Set(), on=host.on;
  host.on=(name,fn,...args)=>{
    if (name!=='agent/pre-step') return on(name,fn,...args);
    guards.add(fn); return ()=>guards.delete(fn);
  };
  let leases=0;
  host.agents={list:()=>[]};
  host.sessionPersistence={stat:async()=>null};
  host.agentPresets={definitions:new Map([['standard',{}]]),presetForSession:()=> 'standard',composedPreset:()=> 'standard',
    async acquireScope(){
      if (++leases<=2) throw new TypeError('private');
      return {key:'ready',async [Symbol.asyncDispose]() {}};
    }};
  const runtime=await startRuntime({dataDir:dir,port:0,host,env:{RESEARCH_MODE:'native'},
    binding:{applicationSnapshot:()=>({mode:'default'}),close(){}}});
  try {
    assert.equal(leases,3);
    assert.equal(runtime.service.feishuConnection().state,'degraded');
    assert.equal(runtime.service.wechatBinding.status().state,'unbound');
    const permitted=async id=>{
      const agent={id,session:{header:{}}};
      for(const check of guards) if ((await check({agent},()=>true))?.kind==='reject') return false;
      return true;
    };
    assert.equal(await permitted('session-feishu-12345678-1234-1234-1234-123456789abc'),false);
    assert.equal(await permitted('ordinary'),true);
    for (const guard of guards) assert.equal(await guard({agent:{id:'unrelated'}},()=>true),true);
  } finally {await runtime.close();}
  assert.equal(guards.size,0);
});
