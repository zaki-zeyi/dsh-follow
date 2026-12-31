import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { WorkbenchModels, supportsWorkbenchModels } from '../server/workbench-models.mjs';

function setup(t, enabled = true, settingsController = false) {
  const bus = new EventEmitter(), settings = new Map(), writes = [], logs = [];
  const agents = new Map();
  const store = {
    setting: key => settings.get(key) ?? null,
    saveSetting: (key, value) => settings.set(key, value),
    runtimeLog: (...args) => logs.push(args),
  };
  const controller = {
    async modelCatalog() {
      return {
        groups: [{ id: 'test', name: '示例模型服务', key: 'must not expose', models: [
          { id: 'flash', name: 'Flash', url: 'must not expose' }, { id: 'pro', name: 'Pro' },
        ] }],
        failures: [{ id: 'unavailable', name: '不可用服务', message: 'contains sensitive diagnostic' }],
      };
    },
    selectModel() { assert.fail('must not update DSH defaults'); },
  };
  const host = { agents, sessionController: controller, on: (event, handler) => { bus.on(event, handler); return () => bus.off(event, handler); } };
  if (settingsController) {
    const { modelCatalog: catalog } = controller;
    delete controller.modelCatalog;
    host.get = key => key === 'modelController' ? { catalog } : undefined;
  }
  const models = new WorkbenchModels(store, host, id => id !== 'ordinary', enabled);
  t.after(() => models.close());
  const agent = id => {
    const owner = { session: { id }, model: { select: value => writes.push([id, value]) } };
    agents.set(id, owner);
    return owner;
  };
  const start = (owner, turn) => bus.emit('session/event', owner.session, { type: 'turn/start', data: { turn } });
  const claim = (owner, turn) => bus.emit('agent/inbox/claimed', { agent: owner, turn });
  return { models, host, controller, logs, writes, agent, start, claim, store, bus };
}

const flash = { provider: 'test', model: 'flash' }, pro = { provider: 'test', model: 'pro' };

test('压缩请求使用工作台选模，进行中的轮次沿用快照，普通宿主请求保留原选模', t => {
  const { agent, start, store, bus } = setup(t);
  const owner = agent('owned');
  const previous = { provider: 'old-provider', model: 'old-model', reasoningEffort: 'low' };
  const choice = { provider: 'new-provider', model: 'pro', reasoningEffort: 'max' };
  const stream = (sessionId = 'owned', purpose = 'compaction') => {
    const options = { ...previous, sessionId, purpose, messages: [] };
    let seen;
    bus.emit('llm/stream', options, () => { seen = { ...options }; });
    return seen;
  };
  const projected = (route, sessionId = 'owned', purpose = 'compaction') => ({ ...route, sessionId, purpose, messages: [] });
  start(owner, 1);
  store.saveSetting('workbench-model', choice);
  assert.deepEqual(stream(), projected(previous));
  bus.emit('session/event', owner.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  assert.deepEqual(stream(), projected(choice));
  start(owner, 2);
  store.saveSetting('workbench-model', flash);
  assert.deepEqual(stream(), projected(choice));
  assert.deepEqual(stream('ordinary'), projected(previous, 'ordinary'));
  assert.deepEqual(stream('owned', 'session-title'), projected(previous, 'owned', 'session-title'));
  bus.emit('session/event', owner.session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });
  assert.deepEqual(stream(), projected(flash));
});

test('DSH 0.3 reads the settings model catalog and applies only the workbench session selection', async t => {
  const { models, host, agent, start, claim, writes } = setup(t, true, true);
  assert.equal(await supportsWorkbenchModels(host), true);
  assert.deepEqual(await models.save(pro), { available: true, selection: { ...pro, name: 'Pro' } });
  const owned = agent('owned'), ordinary = agent('ordinary');
  for (const session of [owned, ordinary]) {
    start(session, 1);
    claim(session, 1);
  }
  assert.deepEqual(writes, [['owned', pro]]);
});

test('offers only model names and IDs from the native catalog; rejects unknown and unsupported routes', async t => {
  const { models, controller } = setup(t);
  assert.deepEqual(models.status(), { available: true, selection: null });
  assert.deepEqual(await models.catalog(), {
    groups: [{ id: 'test', name: '示例模型服务', models: [{ id: 'flash', name: 'Flash' }, { id: 'pro', name: 'Pro' }] }], partial: true,
  });
  assert.deepEqual(await models.save(flash), { available: true, selection: { ...flash, name: 'Flash' } });
  await assert.rejects(models.save({ ...flash, provider: 'unknown' }), { status: 409 });
  await assert.rejects(models.save({ ...flash, model: 'not-advertised' }), { status: 409 });
  await assert.rejects(models.save({ ...flash, sessionId: 'ordinary' }));
  controller.modelCatalog = async () => { throw new Error('token=private'); };
  await assert.rejects(models.save(pro), error => error.status === 503 && !error.message.includes('private'));
  assert.equal(models.status().selection.model, 'flash');
});

test('validates model-specific reasoning IDs and clears an explicit effort without pinning the default', async t => {
  const { models, controller, agent, start, claim, writes } = setup(t);
  controller.modelCatalog = async () => ({
    groups: [{ id: 'test', name: 'Test', models: [
      { id: 'flash', name: 'Flash', reasoning: { efforts: [] } },
      { id: 'pro', name: 'Pro', reasoning: { defaultEffort: 'high', efforts: [
        { id: 'high', name: '高', description: 'not returned' }, { id: 'off', name: '关闭' },
      ] } },
    ] }], failures: [],
  });
  assert.deepEqual((await models.catalog()).groups[0].models, [
    { id: 'flash', name: 'Flash' },
    { id: 'pro', name: 'Pro', reasoning: { defaultEffort: 'high', efforts: [{ id: 'high', name: '高' }, { id: 'off', name: '关闭' }] } },
  ]);
  const selected = { ...pro, reasoningEffort: 'off' };
  assert.deepEqual((await models.save(selected)).selection, { ...selected, name: 'Pro' });
  await assert.rejects(models.save({ ...flash, reasoningEffort: 'high' }), { status: 409 });
  await assert.rejects(models.save({ ...pro, reasoningEffort: 'HIGH' }), { status: 409 });
  await assert.rejects(models.save({ ...pro, reasoningEffort: '' }));
  assert.equal(models.status().selection.reasoningEffort, 'off');

  const owner = agent('owned');
  start(owner, 1);
  assert.deepEqual((await models.save(pro)).selection, { ...pro, name: 'Pro' });
  claim(owner, 1);
  start(owner, 2); claim(owner, 2);
  assert.deepEqual(writes, [['owned', selected], ['owned', pro]]);
});

test('applies the captured choice once per workbench session and revision at the next real turn', async t => {
  const { models, agent, start, claim, writes } = setup(t);
  const existing = agent('existing'), fresh = agent('new'), schedule = agent('schedule'), outside = agent('ordinary');
  start(existing, 1);
  await models.save(pro);
  claim(existing, 1);
  claim(existing, 1); // existing turn, including steering, keeps its previous route
  assert.deepEqual(writes, []);
  start(existing, 2);
  await models.save(flash);
  claim(existing, 2); // capture is fixed when the turn starts, not at claim time
  claim(existing, 2);
  start(existing, 3);
  claim(existing, 3);
  start(existing, 4);
  claim(existing, 4); // no repeated mutation; a later native per-session choice remains valid
  for (const owner of [fresh, schedule, outside]) { start(owner, 1); claim(owner, 1); }
  claim(agent('already-running-on-reload'), 1); // no matching start observed
  assert.deepEqual(writes, [['existing', pro], ['existing', flash], ['new', flash], ['schedule', flash]]);
});

test('older hosts are not mutated and model write failures do not leak sensitive details', async t => {
  assert.equal(await supportsWorkbenchModels({ sessionController: { modelCatalog() {} } }), false);
  const unsupported = setup(t, false);
  assert.deepEqual(unsupported.models.status(), { available: false, selection: null });
  await assert.rejects(unsupported.models.save(flash), { status: 503 });
  const { models, agent, start, claim, logs, writes } = setup(t);
  await models.save(flash);
  const owner = agent('existing');
  owner.model.select = () => { throw new Error('private info'); };
  start(owner, 1); claim(owner, 1);
  assert.equal(logs.length, 1);
  assert.ok(!JSON.stringify(logs).includes('private info'));
  owner.model = agent('existing').model;
  start(owner, 2); claim(owner, 2);
  models.close();
  await models.save(pro);
  start(owner, 3); claim(owner, 3);
  assert.deepEqual(writes, [['existing', flash]]);
});

test('PRD10620 解绑后不再把本轮的工作台模型写入原会话，兼容模式仅接收模型参数', async t => {
  const { models, agent, start, claim, writes } = setup(t);
  const session = agent('wechat-before-rebind');
  let bound = true;
  models.ownsSession = id => bound && id === session.session.id;
  assert.equal(models.selectedRoute(), undefined);
  await models.save(pro);
  assert.deepEqual(models.selectedRoute(), pro);
  start(session, 1);
  bound = false;
  claim(session, 1);
  assert.deepEqual(writes, []);
  bound = true;
  start(session, 2);
  claim(session, 2);
  assert.deepEqual(writes, [[session.session.id, pro]]);
});

test('修复前检查工作台模型，忽略无关会话和旧选项的迟到失败，支持更换模型恢复', async t => {
  const {models,controller,agent,start,store,bus} = setup(t);
  const owner=agent('owned'), other=agent('ordinary'), reported=[];
  store.telemetry = {repair:fields=>reported.push(fields)};
  const fail = (who,turn,status=401) => bus.emit('session/event',who.session,{
    type:'turn/end',data:{turn,reason:{kind:'error',error:{status,message:'secret provider data'}}},
  });
  await models.save(flash);
  start(other,1); fail(other,1);
  assert.equal(await models.repairBlocked(),false);
  start(owner,1);
  await models.save(pro);
  fail(owner,1);
  assert.equal(await models.repairBlocked(),false);
  start(owner,2); fail(owner,2);
  assert.equal(await models.repairBlocked(),true);
  await models.save(flash);
  start(owner,3); fail(owner,3,429);
  assert.equal(await models.repairBlocked(),false);
  assert.deepEqual(reported.map(r=>[r.error_code,r.repair_action]),[
    ['AUTHENTICATION_ERROR','check_model'],['RATE_LIMIT','retry'],
  ]);
  assert.doesNotMatch(JSON.stringify(reported),/secret|provider data/);
  controller.modelCatalog = async () => ({groups:[],failures:[]});
  assert.equal(await models.repairBlocked(),true);
});

test('只有确认可用且路由改变的模型选择才触发恢复',async t=>{
  const {models}=setup(t);
  let changes=0;
  models.onRouteChanged=()=>changes++;
  await assert.rejects(models.save({provider:'test',model:'gone'}));
  assert.equal(changes,0);
  await models.save({provider:'test',model:'flash'});
  await models.save({provider:'test',model:'flash'});
  assert.equal(changes,1);
  await models.save({provider:'test',model:'pro'});
  assert.equal(changes,2);
});

test('额度、鉴权和限流来自实际轮次，切换模型和真实成功清除提示',async t=>{
  const {models,bus,start,agent}=setup(t), a=agent('own');
  const end=(turn,reason)=>bus.emit('session/event',a.session,{type:'turn/end',data:{turn,reason}});
  await models.save(flash);
  start(a,1); end(1,{kind:'error',error:{status:402,message:'private'}});
  assert.equal(models.status().issue,'QUOTA_EXCEEDED');
  assert.doesNotMatch(JSON.stringify(models.status()),/private/);
  start(a,2); await models.save(pro);
  end(2,{kind:'error',error:{status:401}});
  assert.equal(models.status().issue,undefined);
  start(a,3);end(3,{kind:'error',error:{status:429}});
  assert.equal(models.status().issue,'RATE_LIMIT');
  assert.ok(!models.status().blocked);
  start(a,4);end(4,{kind:'completed'});
  assert.equal(models.status().issue,undefined);
});

test('鉴权只按当前工作台模型的连续真实失败计数，过期确认不能解锁下一次暂停', async t=>{
  const {models,store,bus,agent,start}=setup(t), a=agent('own'), other=agent('ordinary');
  const reported=[], resumed=[];
  store.telemetry={modelGuard:(...event)=>reported.push(event)};
  const finish=(owner,turn,status)=>{
    start(owner,turn);
    const reason=status?{kind:'error',error:{status,message:'private data'}}:{kind:'completed'};
    bus.emit('session/event',{id:owner.session.id},{type:'turn/end',data:{turn,reason}});
  };
  await models.save(flash);
  finish(a,1,401);
  finish(other,2,401);
  finish(a,3,502);
  finish(a,4,401);
  assert.equal(models.status().pause,undefined);
  finish(a,5,401);
  const {id}=models.status().pause;
  assert.throws(()=>models.guard.assertReady(),{code:'MODEL_AUTH_PAUSED'});
  await models.save(flash);
  assert.equal(models.status().pause.id,id);
  await models.save(pro);
  models.guard.assertReady();
  assert.throws(()=>models.confirmAuth(id),{status:409});
  await models.save(flash);
  models.onRouteChanged=reason=>resumed.push(reason);
  const older=agent('earlier-session');
  start(older,23);
  models.confirmAuth(id);
  bus.emit('session/event',older.session,{type:'turn/end',data:{turn:23,reason:{kind:'error',error:{status:401}}}});
  assert.equal(models.status().pause,undefined);
  assert.deepEqual(resumed,['model_auth']);
  assert.equal(models.guard.state().single,true);
  finish(a,6,401);
  assert.notEqual(models.status().pause.id,id);
  assert.throws(()=>models.confirmAuth(id),{status:409});
  models.confirmAuth(models.status().pause.id);
  finish(a,7);
  assert.equal(models.guard.state().single,false);
  assert.deepEqual(reported,[['authentication'],['confirmed'],['authentication'],['confirmed']]);
});

test('共享限流按模型跨会话与重启生效，并发失败只升一级，迟到的成功不缩短窗口',async t=>{
  const {models,store,host,bus,agent,start}=setup(t), a=agent('a'), b=agent('b');
  let now=1_000_000;
  models.guard.now=()=>now;
  const end=(owner,turn,status)=>bus.emit('session/event',owner.session,{type:'turn/end',data:{turn,
    reason:status?{kind:'error',error:{status}}:{kind:'completed'}}});
  await models.save(flash);
  start(a,1);start(b,1);end(a,1,429);
  const until=now+300000;
  assert.deepEqual(models.status().pause,{reason:'rate_limit',retryAt:until});
  now+=100;
  end(b,1,429);
  start(a,2);end(a,2);
  assert.equal(models.status().pause.retryAt,until);
  await models.save(pro);
  assert.equal(models.status().pause,undefined);
  await models.save(flash);
  const second=new WorkbenchModels(store,host,()=>false,true);
  second.guard.now=()=>now;
  assert.equal(second.status().pause.retryAt,until);
  second.close();
  assert.throws(()=>models.guard.assertReady(),{status:429,code:'MODEL_RATE_PAUSED'});
  now=until;
  for (const minutes of [15,30,30]) {
    models.guard.assertReady();
    assert.equal(models.guard.state().single,true);
    start(b,now);end(b,now,429);
    assert.equal(models.status().pause.retryAt,now+minutes*60000);
    now+=minutes*60000;
    assert.equal(models.status().pause,undefined);
  }
  start(b,4);end(b,4);
  assert.equal(models.guard.state().single,false);
  start(a,5);end(a,5,429);
  assert.equal(models.status().pause.retryAt,now+300000);
});

test('网络与超时共享暂停，迟到的结果不能放行，切换模型与重启隔离',async t=>{
  const {models,store,host,bus,agent,start}=setup(t), a=agent('a'), b=agent('b');
  const events=[];
  store.telemetry={modelGuard:(...args)=>events.push(args)};
  let now=2_000_000;
  models.guard.now=()=>now;
  const end=(owner,turn,code)=>bus.emit('session/event',owner.session,{type:'turn/end',data:{turn,
    reason:code?{kind:'error',error:{code}}:{kind:'completed'}}});
  await models.save(flash);
  start(a,1); end(a,1,'ECONNRESET');
  assert.equal(models.status().pause,undefined);
  now+=16*60000;
  start(a,2); end(a,2,'ETIMEDOUT');
  assert.equal(models.status().pause,undefined);
  start(b,1); start(a,3); end(a,3,'NETWORK_ERROR');
  assert.deepEqual(models.status().pause,{reason:'network',retryAt:now+300000});
  assert.throws(()=>models.guard.assertReady(),{code:'MODEL_NETWORK_PAUSED'});
  end(b,1);
  await models.save(pro);
  assert.equal(models.status().pause,undefined);
  await models.save(flash);
  const reloaded=new WorkbenchModels(store,host,()=>false,true);
  reloaded.guard.now=()=>now;
  assert.equal(reloaded.status().pause.reason,'network');
  reloaded.close();
  for (const minutes of [5,15,30]) {
    assert.equal(models.status().pause.retryAt,now+minutes*60000);
    now+=minutes*60000;
    assert.equal(models.guard.state().single,true);
    start(a,4); end(a,4,minutes===30?undefined:'AI_TIMEOUT');
  }
  assert.equal(models.guard.state().single,false);
  assert.deepEqual(events.map(x=>x[0]),['network','network','network','network_recovered']);
});

test('单次传输失败后限为单任务，旧任务迟到成功不清除探测，正常完成或窗口结束恢复并发',async t=>{
  const {models}=setup(t);
  const guard=models.guard;
  let now=10000;
  guard.now=()=>now;
  guard.observe('NETWORK_ERROR',now-100);
  assert.equal(guard.state().single,true);
  assert.doesNotThrow(()=>guard.assertReady());
  guard.observe('completed',now-50);
  assert.equal(guard.state().single,true);
  guard.observe('completed',now);
  assert.equal(guard.state().single,false);
  guard.observe('AI_TIMEOUT',now);
  now+=15*60000+1;
  assert.equal(guard.state().single,false);
});
