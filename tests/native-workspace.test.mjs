import {test} from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {fixture} from './helpers.mjs';
import {mockHost} from './fixtures/fake-native-host.mjs';
import {NativeSessions} from '../server/native-sessions.mjs';
const task=n=>({id:'task-'+n,prompt:'Test research',direction:'测试',sources:'web'});
function setup(host = mockHost()){const f=fixture(),workRoot=resolve(f.dir,'sessions'),sessions=new NativeSessions(f.store,host,{workRoot});return{...f,host,workRoot,sessions,async finish(){sessions.close();await f.close();}};}

// Model host deletion without deleting the directory or the sessions' own cwd records.
function mutableWorkspaceHost() {
 const host = mockHost(), workspaces = new Map();
 const registrationPaths = [], attemptedWorkspaceIds = [], allocatedSessionIds = [];
 host.workspaceRegistry = {
  get: id => workspaces.get(id),
  delete: id => workspaces.delete(id),
  async create(path, title) {
   registrationPaths.push(path);
   const existing = [...workspaces.values()].find(w => w.path === path);
   if (existing) return existing;
   const workspace = {
    id: `workspace-${registrationPaths.length}`, path, title, sessionIds: [],
    async attachSession(id) {
     assert.equal(host.sessionCwds.get(id), path);
     this.sessionIds.push(id);
    },
   };
   workspaces.set(workspace.id, workspace);
   return workspace;
  },
 };
 host.sessionController.create = async ({ workspaceId, agentPreset }) => {
  attemptedWorkspaceIds.push(workspaceId);
  const workspace = workspaces.get(workspaceId);
  if (!workspace) throw Object.assign(Error('workspace not found'), { code: 'workspace/not-found', details: { workspaceId } });
  const sessionId = `session-${allocatedSessionIds.length + 1}`;
  allocatedSessionIds.push(sessionId);
  host.sessionCwds.set(sessionId, workspace.path);
  await workspace.attachSession(sessionId);
  return { sessionId, agentPreset };
 };
 return { host, registrationPaths, attemptedWorkspaceIds, allocatedSessionIds };
}
test('回归：并行会话创建显式传workspaceId并真正归入唯一插件工作区',async()=>{
 const f=setup();try{const metas=await Promise.all([1,2,3].map(n=>f.sessions.create(task(n))));const groups=f.host.workspaceRegistry.list();assert.equal(groups.length,1);assert.equal(groups[0].title,'dsh-follow');assert.equal(groups[0].sessionIds.length,3);assert.ok(metas.every(v=>v.workspaceId===groups[0].id));assert.ok(f.host.calls.filter(v=>v.kind==='create').every(v=>v.workspaceId===groups[0].id&&v.cwd===undefined));}finally{await f.finish();}
});
test('新建 DSH 会话使用任务主题，重试沿用原会话和用户标题', async () => {
 const f = setup();
 try {
  const first = { ...task(1), direction: '主题日报 · 端侧模型 · 2026-12-12' };
  const second = { ...task(2), direction: '友商分析 · 光羽芯辰×后摩智能' };
  const original = await f.sessions.create(first);
  const another = await f.sessions.create(second);
  await f.host.sessionController.rename({ sessionId: original.sessionId, title: '用户改过的标题' });
  const retry = await f.sessions.create({ ...first, terminalId: original.id });
  assert.equal(retry.sessionId, original.sessionId);
  assert.deepEqual(f.host.calls.filter(call => call.kind === 'rename'), [
   { kind: 'rename', sessionId: original.sessionId, title: first.direction },
   { kind: 'rename', sessionId: another.sessionId, title: second.direction },
   { kind: 'rename', sessionId: original.sessionId, title: '用户改过的标题' },
  ]);
  assert.equal(f.host.created, 2);
 } finally { await f.finish(); }
});

test('DSH 改名失败时原生会话继续可用并记录错误', async () => {
 const host = mockHost();
 host.sessionController.rename = async () => {
  throw Object.assign(new Error('rename unavailable'), { code: 'gateway/internal' });
 };
 const f = setup(host);
 try {
  const meta = await f.sessions.create(task(1));
  assert.equal(f.store.terminal(meta.id).sessionId, meta.sessionId);
  assert.equal(f.host.created, 1);
  assert.equal(f.store.runtimeLogs().find(row => row.event === 'native.session.rename.failed')?.details.taskId, 'task-1');
 } finally { await f.finish(); }
});

test('回归：插件重载恢复已有未分组会话和定时会话，不重复创建也不执行任务',async()=>{
 const f=setup();let reloaded;try{const first=await f.sessions.create(task(1)),w=f.host.workspaceRegistry.list()[0];const schedule=await f.host.sessionController.create({cwd:w.path});f.store.saveSetting('briefing-schedule',{sessionId:schedule.sessionId});w.sessionIds=[];const count=f.host.created;f.sessions.close();reloaded=new NativeSessions(f.store,f.host,{workRoot:f.workRoot});await reloaded.reconcileWorkspace();assert.equal(f.host.created,count);assert.equal(f.host.workspaceRegistry.list().length,1);assert.ok(w.sessionIds.includes(first.sessionId));assert.ok(w.sessionIds.includes(schedule.sessionId));assert.equal(f.host.calls.filter(v=>v.kind==='prompt').length,0);assert.equal(f.store.terminal(first.id).workspaceId,w.id);const next=await reloaded.create({...task(1),terminalId:first.id});assert.equal(next.sessionId,first.sessionId);assert.equal(f.host.created,count);}finally{reloaded?.close();await f.finish();}
});
test('回归：归组只处理插件记录，不移动用户会话，旧cwd不匹配时保留并记录原因',async()=>{
 const f=setup();try{const first=await f.sessions.create(task(1)),w=f.host.workspaceRegistry.list()[0];const user=await f.host.sessionController.create({cwd:'/other/user'});w.sessionIds=[];f.host.sessionCwds.set(first.sessionId,'/legacy/incompatible');await f.sessions.reconcileWorkspace();assert.ok(!w.sessionIds.includes(user.sessionId));assert.ok(!w.sessionIds.includes(first.sessionId));assert.ok(f.store.terminal(first.id).workspaceBindingError);assert.deepEqual(f.sessions.workspaceState().unboundSessionIds,[first.sessionId]);assert.equal(f.host.created,2);}finally{await f.finish();}
});
test('回归：宿主缺少工作区能力时失败关闭，不回退创建未分组会话',async()=>{
 const f=setup();try{delete f.host.workspaceRegistry;await assert.rejects(f.sessions.create(task(1)),/工作区/);assert.equal(f.host.created,0);}finally{await f.finish();}
});

test('PRD4549 升级原地更名插件工作区，保留 ID、目录、历史与定时会话',async()=>{
 const f=setup();let reloaded;
 try {
  const first=await f.sessions.create(task(1)), workspace=f.host.workspaceRegistry.list()[0];
  await workspace.setTitle('dsh-industry-research');
  const scheduled=await f.host.sessionController.create({workspaceId:workspace.id,agentPreset:'standard'});
  f.store.saveSetting('briefing-schedule',{sessionId:scheduled.sessionId});
  const before={id:workspace.id,path:workspace.path,sessions:[...workspace.sessionIds]};
  f.sessions.close();reloaded=new NativeSessions(f.store,f.host,{workRoot:f.workRoot});
  await Promise.all([reloaded.reconcileWorkspace(),reloaded.workspace()]);
  assert.equal(workspace.title,'dsh-follow');assert.equal(workspace.id,before.id);assert.equal(workspace.path,before.path);
  assert.deepEqual(workspace.sessionIds,before.sessions);assert.equal(f.host.workspaceRegistry.list().length,1);
  assert.equal(f.host.calls.filter(v=>v.kind==='prompt').length,0);
  assert.equal(reloaded.get(first.id).sessionId,first.sessionId);
  assert.equal(f.store.setting('native-workspace').title,'dsh-follow');
 }finally{reloaded?.close();await f.finish();}
});

test('PRD4549 更名失败不新建替代工作区或丢失历史，下次可重试',async()=>{
 const f=setup();
 try {
  const w=await f.host.workspaceRegistry.create(resolve(f.workRoot,'workspace'),'行研工作台');
  const rename=w.setTitle;w.setTitle=async()=>{throw Error('disk failure');};
  await assert.rejects(f.sessions.workspace(),/disk failure/);assert.equal(f.host.created,0);assert.equal(f.host.workspaceRegistry.list().length,1);
  w.setTitle=rename;assert.equal((await f.sessions.workspace()).id,w.id);assert.equal(w.title,'dsh-follow');
 }finally{await f.finish();}
});

test('active plugin recovers a deleted workspace once for concurrent tasks without replacing retained sessions', async () => {
 const { host, registrationPaths, attemptedWorkspaceIds, allocatedSessionIds } = mutableWorkspaceHost();
 const f = setup(host);
 try {
  const first = await f.sessions.create(task(1));
  const oldWorkspace = host.workspaceRegistry.get(first.workspaceId);
  host.workspaceRegistry.delete(oldWorkspace.id);

  const metas = await Promise.all([f.sessions.create(task(2)), f.sessions.create(task(3))]);
  const replacement = host.workspaceRegistry.get(metas[0].workspaceId);
  assert.notEqual(replacement.id, oldWorkspace.id);
  assert.deepEqual(registrationPaths, [oldWorkspace.path, oldWorkspace.path]);
  assert.equal(replacement.title, 'dsh-follow');
  assert.deepEqual(attemptedWorkspaceIds, [oldWorkspace.id, replacement.id, replacement.id]);
  assert.deepEqual(f.store.setting('native-workspace'), { id: replacement.id, path: oldWorkspace.path, title: 'dsh-follow' });
  assert.deepEqual(new Set(replacement.sessionIds), new Set(metas.map(meta => meta.sessionId)));

  const retained = await f.sessions.create({ ...task(1), terminalId: first.id });
  assert.equal(retained.sessionId, first.sessionId);
  assert.equal(retained.workspaceId, replacement.id);
  assert.ok(replacement.sessionIds.includes(first.sessionId));
  assert.equal(allocatedSessionIds.length, 3);
 } finally { await f.finish(); }
});

test('session creation retries once if its workspace disappears after validation', async () => {
 const { host, registrationPaths, attemptedWorkspaceIds, allocatedSessionIds } = mutableWorkspaceHost();
 const f = setup(host);
 try {
  const oldWorkspace = await f.sessions.workspace();
  const create = host.sessionController.create;
  let existingReplacement;
  host.sessionController.create = async request => {
   if (request.workspaceId === oldWorkspace.id) {
    host.workspaceRegistry.delete(oldWorkspace.id);
    existingReplacement = await host.workspaceRegistry.create(oldWorkspace.path, 'dsh-follow');
   }
   return create(request);
  };

  const created = await f.sessions.create(task(1));
  assert.equal(created.workspaceId, existingReplacement.id);
  assert.deepEqual(attemptedWorkspaceIds, [oldWorkspace.id, existingReplacement.id]);
  assert.deepEqual(allocatedSessionIds, [created.sessionId]);
  assert.deepEqual(registrationPaths, [oldWorkspace.path, oldWorkspace.path, oldWorkspace.path]);
 } finally { await f.finish(); }
});

test('repeated workspace deletion during creation does not cause an unbounded retry', async () => {
 const { host, attemptedWorkspaceIds, allocatedSessionIds } = mutableWorkspaceHost();
 const f = setup(host);
 try {
  const create = host.sessionController.create;
  host.sessionController.create = request => {
   host.workspaceRegistry.delete(request.workspaceId);
   return create(request);
  };
  await assert.rejects(f.sessions.createHostSession(), { code: 'workspace/not-found' });
  assert.equal(attemptedWorkspaceIds.length, 2);
  assert.notEqual(attemptedWorkspaceIds[1], attemptedWorkspaceIds[0]);
  assert.equal(allocatedSessionIds.length, 0);

  host.sessionController.create = create;
  const created = await f.sessions.createHostSession();
  assert.deepEqual(allocatedSessionIds, [created.sessionId]);
 } finally { await f.finish(); }
});

test('failure after the host allocates a session is not retried even if the workspace was deleted', async () => {
 const { host, registrationPaths, attemptedWorkspaceIds, allocatedSessionIds } = mutableWorkspaceHost();
 const f = setup(host);
 try {
  const create = host.sessionController.create;
  host.sessionController.create = async request => {
   const { sessionId } = await create(request);
   host.workspaceRegistry.delete(request.workspaceId);
   throw Object.assign(Error('attach failed'), { code: 'session/workspace-attach-failed', details: { workspaceId: request.workspaceId, sessionId } });
  };
  await assert.rejects(f.sessions.createHostSession(), { code: 'session/workspace-attach-failed' });
  assert.equal(attemptedWorkspaceIds.length, 1);
  assert.equal(allocatedSessionIds.length, 1);
  assert.equal(registrationPaths.length, 1);
 } finally { await f.finish(); }
});

test('工作空间注册就绪后原地恢复，权限错误不重试，启动事件只保留分类',async t=>{
  const {prepareWorkspace,startupFields}=await import('../server/runtime-diagnostics.mjs');
  const f=setup();
  t.after(()=>f.finish());
  const registry=f.host.workspaceRegistry;
  let calls=0;
  const create=registry.create.bind(registry);
  registry.create=async(...args)=>{
    if (++calls===1) throw Error('workspace registry is not started yet');
    return create(...args);
  };
  const startup={step:'workspace',retries:0};
  await prepareWorkspace(f.sessions,startup);
  const fields=startupFields(startup);
  assert.deepEqual([calls,registry.list().length,f.host.created],[2,1,0]);
  assert.deepEqual([fields.workspace_step,fields.workspace_error_kind,fields.workspace_retries,fields.workspace_recovered],
    ['register','not_ready',1,true]);
  assert.doesNotMatch(JSON.stringify(fields),/private-path/);
  assert.equal(fields.workspace_register_result,'registered');
  assert.ok(fields.workspace_elapsed_ms>=fields.workspace_register_ms);
  f.sessions.cachedWorkspace=null;
  registry.create=async()=>{calls++;throw Object.assign(Error('private-path'),{code:'EACCES'});};
  const reuse={step:'workspace',retries:0};
  await prepareWorkspace(f.sessions,reuse);
  assert.equal(calls,2);
  assert.equal(startupFields(reuse).workspace_register_result,'reused');
  // Remove the registration to actually exercise permission denial on creation.
  f.sessions.cachedWorkspace=null;
  registry.get=()=>undefined;
  const failure={step:'workspace',retries:0};
  await assert.rejects(prepareWorkspace(f.sessions,failure),{code:'EACCES'});
  assert.equal(calls,3);
  assert.equal(startupFields(failure).workspace_error_kind,'permission');
  assert.equal(startupFields(failure).workspace_host_code,'EACCES');
  assert.equal(startupFields(failure).workspace_register_result,'rejected');
  registry.create=async()=>{calls++;throw Object.assign(Error('workspace domain is inconsistent: private-path'),{status:409,code:'private-code'});};
  const conflict={step:'workspace',retries:0};
  await assert.rejects(prepareWorkspace(f.sessions,conflict),{status:409});
  assert.equal(calls,4);
  assert.equal(startupFields(conflict).workspace_error_kind,'inconsistent');
  assert.equal(startupFields(conflict).workspace_host_status,409);
  assert.doesNotMatch(JSON.stringify(startupFields(conflict)),/private/);
});

test('宿主工作区始终不可用时最多重试两次',async()=>{
  const {prepareWorkspace}=await import('../server/runtime-diagnostics.mjs');
  const startup={step:'workspace',retries:0};
  let calls=0;
  await assert.rejects(prepareWorkspace({async reconcileWorkspace(probe){
    calls++;probe.step='registry';throw Object.assign(Error(),{code:'workspace/not-ready'});
  }},startup));
  assert.equal(calls,3);
  assert.equal(startup.workspaceRetries,2);
});

test('注册接口可用但直接拒绝时只复查一次，权限故障不重试',async()=>{
  const {prepareWorkspace,startupFields}=await import('../server/runtime-diagnostics.mjs');
  let calls=0;
  const startup={step:'workspace',retries:0};
  await prepareWorkspace({async reconcileWorkspace(probe){
    Object.assign(probe,{step:'register',registryReady:true,registrationPresent:false});
    if (++calls===1) throw Error('private');
    return {id:'workspace'};
  }},startup);
  assert.equal(calls,2);
  assert.equal(startupFields(startup).workspace_recovered,true);
  calls=0;
  await assert.rejects(prepareWorkspace({async reconcileWorkspace(probe){
    Object.assign(probe,{step:'register',registryReady:true});calls++;throw Object.assign(Error('private'),{status:403});
  }},{step:'workspace',retries:0}),{status:403});
  assert.equal(calls,1);
});

test('工作区拒绝保留未重试原因，不暴露宿主私有错误码或目录',async()=>{
  const {prepareWorkspace,startupFields}=await import('../server/runtime-diagnostics.mjs');
  for (const [details,kind,decision,retries] of [
    [{code:'private-path'},'other_code','unknown_code',0],
    [{status:403},'status','host_status',0],
    [{},'plain_error','plain_retry_used',1],
  ]) {
    const startup={step:'workspace',retries:0};
    await assert.rejects(prepareWorkspace({async reconcileWorkspace(probe){
      Object.assign(probe,{step:'register',registryReady:true,registrationPresent:true,registerResult:'rejected'});
      throw Object.assign(Error('private registry'),details);
    }},startup));
    const result=startupFields(startup);
    assert.deepEqual([result.workspace_rejection,result.workspace_retry_decision,result.startup_retries],[kind,decision,retries]);
    assert.doesNotMatch(JSON.stringify(result),/private/);
  }
});

test('DSH 0.4 从默认环境恢复工作区目录，补全旧记录并保留会话归属', async t => {
  const f = setup();
  t.after(() => f.finish());
  const registry = f.host.workspaceRegistry;
  const path = resolve(f.workRoot, 'workspace');
  const workspace = Object.freeze({ id: 'original', title: 'dsh-follow', defaultEnvironmentId: 'env', sessionIds: ['kept'] });
  registry.get = id => id === workspace.id ? workspace : undefined;
  registry.create = async () => assert.fail('must reuse the matching environment on upgrade');
  registry.environments = { mainDirectory(id) { assert.equal(id, 'env'); return path; } };
  f.store.saveSetting('native-workspace', { id: workspace.id, title: workspace.title });
  assert.equal(await f.sessions.reconcileWorkspace(), workspace);
  assert.deepEqual(f.sessions.workspaceState(), {
    id: 'original', title: 'dsh-follow', path, sessionIds: ['kept'], unboundSessionIds: [],
  });
  assert.equal(f.host.created, 0);
});

test('工作区缺少有效目录或新旧目录冲突时，不覆盖已保存的归属，不创建会话', async t => {
  const f = setup();
  t.after(() => f.finish());
  const registry = f.host.workspaceRegistry;
  const saved = { id: 'kept', title: 'dsh-follow', path: resolve(f.workRoot, 'workspace') };
  f.store.saveSetting('native-workspace', saved);
  for (const [directory, path] of [[undefined], [''], ['relative'], [resolve(f.workRoot, 'different'), saved.path]]) {
    registry.create = async () => ({ id: 'new', title: saved.title, defaultEnvironmentId: 'env', sessionIds: [], path });
    if (directory !== undefined) registry.environments = { mainDirectory: () => directory };
    await assert.rejects(f.sessions.createHostSession(), { code: 'workspace/not-ready' });
    assert.deepEqual(f.store.setting('native-workspace'), saved);
  }
  assert.equal(f.host.created, 0);
});

test('升级期间注册返回未知码只重读一次，原工作区迟到可恢复，不重复写入',async t=>{
  const {prepareWorkspace,startupFields}=await import('../server/runtime-diagnostics.mjs');
  for (const late of [true,false]) {
    const f=setup();
    t.after(()=>f.finish());
    const path=resolve(f.workRoot,'workspace'), registry=f.host.workspaceRegistry;
    const workspace=await registry.create(path,'dsh-follow');
    f.store.saveSetting('native-workspace',{id:workspace.id,path});
    let writes=0,reads=0;
    registry.get=()=>{reads++;return late && writes ? workspace : undefined;};
    registry.create=async()=>{writes++;throw Object.assign(Error('private-folder'),{code:'WORKSPACE_PRIVATE_ID',syscall:'realpath',cause:{code:'ENODEV',path:'private-folder'}});};
    const start={step:'workspace',retries:0};
    if (late) assert.equal(await prepareWorkspace(f.sessions,start),workspace);
    else await assert.rejects(prepareWorkspace(f.sessions,start),{code:'WORKSPACE_PRIVATE_ID'});
    const fields=startupFields(start);
    assert.equal(writes,1);
    assert.equal(reads,late?3:2);
    assert.equal(fields.workspace_lookup,'missing');
    assert.equal(fields.workspace_recheck,late?'matched':'missing');
    assert.equal(fields.workspace_register_result,late?'reused':'rejected');
    assert.equal(fields.workspace_retry_decision,'lookup_only');
    assert.equal(fields.workspace_recovered,late);
    assert.equal(fields.workspace_host_code_family,'workspace');
    assert.equal(fields.workspace_syscall,'realpath');
    assert.equal(fields.workspace_cause_code,'ENODEV');
    assert.doesNotMatch(JSON.stringify(fields),/private/i);
    assert.equal(f.host.created,0);
  }
});

test('历史 id 指向其他目录时按插件路径重新注册，错误目录不得改名或接入',async t=>{
  const {prepareWorkspace,startupFields}=await import('../server/runtime-diagnostics.mjs');
  const f=setup();
  t.after(()=>f.finish());
  const registry=f.host.workspaceRegistry,path=resolve(f.workRoot,'workspace');
  const unrelated=await registry.create(resolve(f.workRoot,'other'),'keep');
  const saved={id:unrelated.id,path};
  f.store.saveSetting('native-workspace',saved);
  const create=registry.create;
  registry.create=async()=>unrelated;
  await assert.rejects(prepareWorkspace(f.sessions,{step:'workspace',retries:0}),{code:'workspace/path-mismatch'});
  assert.equal(unrelated.title,'keep');
  assert.deepEqual(f.store.setting('native-workspace'),saved);
  registry.create=create;
  const start={step:'workspace',retries:0};
  const recovered=await prepareWorkspace(f.sessions,start);
  assert.notEqual(recovered.id,unrelated.id);
  assert.equal(startupFields(start).workspace_lookup,'path_mismatch');
  assert.equal(recovered.path,path);
  assert.equal(f.host.created,0);
});
