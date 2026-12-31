import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { reportStorage, verifyStoragePath, verifyQueuedTarget, checkStorageWrite } from '../server/report-storage.mjs';
import { storageOperation } from '../server/lark-write-policy.mjs';
import { ensureLibraryScope, library, libraryKey, refreshLibrary, requireLibraryScope, sharedCompanyCards, companyTaskInput } from '../server/industry.mjs';
import { verifyHandoff } from '../server/agent-handoff.mjs';
import { startRuntime } from '../server/runtime.mjs';
import { mockHost } from './fixtures/fake-native-host.mjs';
import { until } from './helpers.mjs';

const folder = (token,name) => ({type:'folder',token,name});
const doc = (token,name) => ({type:'docx',token,name,url:'https://example.feishu.cn/docx/'+token});
const app = {mode:'default'};
const root = {rootName:'新地址',folderToken:'newRoot'};
const company = (token,name) => ({name,url:doc(token).url,dimensions:['融资'],updatedAt:'2026-12-31T05:00:00Z'});
const input = {companies:['甲'],dimensions:['融资'],sources:['全网']};
function setup() {
  const tree = {newRoot:[folder('group','Company Tracking')],group:[folder('profiles','公司档案')],
    profiles:[doc('one','甲'),doc('index','公司索引')]};
  const settings = new Map(), reads = [];
  const meta = {id:'term',taskId:'task',sessionId:'session',deliveryRequestId:'request',agentHandoff:true};
  const task = {id:meta.taskId,terminalId:meta.id,nativeSessionId:meta.sessionId,industry:input,feishuRoot:root,feishuApp:app};
  const store = {setting:key=>settings.get(key),saveSetting:(key,value)=>{settings.set(key,value);return value;},
    terminal:()=>meta,list:()=>[]};
  const directories = {list:async(_,token)=>{reads.push(token); assert.ok(tree[token],'意外访问了目录 '+token); return tree[token];}};
  const service = {store,directories,require:()=>task,feishuSettings:()=>root,assertStorageLocation(){},
    binding:{applicationSnapshot:()=>app,requireBound:async()=>({openId:'owner'})}};
  const receipt = {requestId:meta.deliveryRequestId,folderToken:'newRoot',libraryFolderToken:'profiles',url:doc('one').url,companies:[company('one','甲')]};
  return {tree,store,reads,meta,task,service,receipt};
}
test('重现切换地址后 10 家变 26 家，升级时不读旧索引，按当前目录恢复且保留旧根目录数据',async()=>{
  const {tree,store,service,reads} = setup();
  const old = {rootName:'原地址',folderToken:'oldRoot'};
  const companies = Array.from({length:26},(_,i)=>company('old'+i,'企业'+i));
  for(const r of [old,root])store.saveSetting(libraryKey(r,app),{rootFolderToken:r.folderToken,folderToken:'wrong',manifestUrl:doc('oldIndex').url,companies});
  const original=store.setting(libraryKey(old,app));
  tree.newRoot=[folder('topics','Topic Tracking')];
  requireLibraryScope(store,service.directories,async()=>assert.fail('不可访问旧索引'));
  assert.deepEqual(library(store,root,app).companies,[]);
  assert.deepEqual(sharedCompanyCards(store,root,app).companies,[]);
  await Promise.all([ensureLibraryScope(store,root,app),ensureLibraryScope(store,root,app)]);
  assert.equal(library(store,root,app).folderToken,null);
  assert.equal(library(store,root,app).manifestUrl,null);
  assert.deepEqual(reads,['newRoot']);
  assert.deepEqual(store.setting(libraryKey(old,app)),original);
  tree.newRoot.push(folder('profiles','全量信息库'));
  tree.profiles=companies.slice(0,10).map((c,i)=>doc('old'+i,c.name));
  tree.profiles.push(doc('newIndex','公司索引'));
  const fresh=await refreshLibrary(store,root,app,async(_,args)=>{
    assert.ok(args.includes(doc('newIndex').url));
    const duplicate={...companies[0],dimensions:['产品']};
    return {stdout:JSON.stringify({data:{document:{content:JSON.stringify({companies:[...companies,duplicate]})}}})};
  });
  assert.deepEqual(fresh.companies.map(c=>c.name),companies.slice(0,10).map(c=>c.name));
  assert.equal(sharedCompanyCards(store,root,app).companies.length,10);
  assert.deepEqual(fresh.companies[0].dimensions,['融资','产品']);
});
test('目录读取失败时不清空旧缓存、不向新位置暴露未核验记录，恢复后重新检查',async()=>{
  const {store,service,tree} = setup();
  const stale={folderToken:'wrong',companies:[company('other','乙')]};
  const key=libraryKey(root,app);
  store.saveSetting(key,stale);
  requireLibraryScope(store,{list:async()=>{throw new Error('offline');}});
  await assert.rejects(ensureLibraryScope(store,root,app),/offline/);
  assert.equal(store.setting(key),stale);
  assert.deepEqual(library(store,root,app).companies,[]);
  tree.profiles.pop();
  requireLibraryScope(store,service.directories);
  await ensureLibraryScope(store,root,app);
  assert.deepEqual(library(store,root,app).companies.map(c=>c.name),['甲']);
});
test('根目录正确但公司目录属于旧地址，验收在读取文档或索引前拒绝',async()=>{
  const {service,task,meta,receipt,reads}=setup();
  service.queuedSaves={documents:{files(){assert.fail('不能打开旧文件夹');}}};
  const check={};
  await assert.rejects(verifyHandoff(service,task,meta,{...receipt,libraryFolderToken:'wrong'},undefined,false,check),
    err=>err.diagnosticCause==='DIRECTORY_MISMATCH');
  assert.equal(check.directoryResult,'mismatch');
  assert.deepEqual(reads,['newRoot','group']);
  await verifyStoragePath(service,task,receipt,'profiles');
  await verifyQueuedTarget(service,task,{role:'company',parent:'profiles'},doc('one').url);
  await assert.rejects(verifyQueuedTarget(service,task,{role:'company',parent:'wrong'}),/存储位置/);
  await assert.rejects(verifyQueuedTarget(service,task,{role:'company',parent:'profiles'},doc('other').url),/存储位置/);
});
test('拒绝跨目录快捷方式、父目录矛盾、同名歧义。指定独立位置时仅使用其 ID',async()=>{
  const {task,tree,service,receipt}=setup();
  tree.group[0].shortcut_info={target_token:'wrong',target_type:'folder'};
  await assert.rejects(verifyStoragePath(service,task,receipt,'profiles'),/存储位置/);
  tree.group=[{...folder('profiles','公司档案'),parent_token:'other'}];
  await assert.rejects(verifyStoragePath(service,task,receipt,'profiles'),/存储位置/);
  tree.group=[folder('profiles','公司档案')];
  tree.newRoot.push(folder('old','全量信息'));
  await assert.rejects(verifyStoragePath(service,task,receipt,'profiles'),/多个/);
  task.feishuRoot={...root,locations:{library:{token:'external'}}};
  await verifyStoragePath(service,task,{...receipt,libraryFolderToken:'external'},'external');
  await assert.rejects(verifyStoragePath(service,task,receipt,'profiles'),/存储位置/);
});
test('独立核对公司日报、周报、友商、资料及主题目录，不从其他根目录补齐',async()=>{
  const {task,tree,service}=setup();
  delete task.industry;
  tree.group.push(folder('daily','日报'),folder('weekly','Weekly Reports'),folder('material','内部资料'),folder('analysis','友商分析'));
  tree.material=[folder('notes','会议纪要'),folder('source','原始资料'),folder('text','逐字稿')];
  tree.newRoot.push(folder('topics','主题追踪'));
  tree.topics=[folder('topic','专题一'),folder('digest','汇总日报')];
  tree.topic=[folder('topicDaily','Daily Reports')];
  for(const [fields,role,token] of [
    [{briefing:{kind:'daily'}},'reportFolderToken','daily'],[{briefing:{kind:'weekly'}},'reportFolderToken','weekly'],
    [{internal:{}},'reportFolderToken','text'],[{analysis:{}},'analysisFolderToken','analysis'],
    [{topicDigest:{}},'reportFolderToken','digest'],[{topic:{topicId:'one',question:'专题一',workflowVersion:468,window:{}}},'topicDailyFolderToken','topicDaily']
  ]) {
    const t={...task,...fields};
    assert.equal((await reportStorage(service,t)).path[role],token);
    await assert.rejects(verifyStoragePath(service,t,{folderToken:'newRoot',[role]:'old'},'old'),/存储位置/);
  }
});
test('命令只提交唯一的写入坐标，拒绝覆盖参数、未知写入、旧文档和过期会话',async()=>{
  const {service,meta}=setup();
  const op=storageOperation(['--profile','abc','docs','+update','--doc',doc('one').url,'--content','私密内容'],'abc');
  assert.deepEqual(op,{action:'update',target:doc('one').url});
  assert.throws(()=>storageOperation(['docs','+create','--parent-token','profiles','--parent-token=other']));
  assert.throws(()=>storageOperation(['docs','+create','--parent-token','profiles','--app','other']));
  assert.throws(()=>storageOperation(['drive','files','move','--params','{}']));
  const guard={terminalId:meta.id,requestId:meta.deliveryRequestId};
  await checkStorageWrite(service,'task',{...guard,...op});
  await assert.rejects(checkStorageWrite(service,'task',{...guard,...op,target:'other'}),/停止更新/);
  await assert.rejects(checkStorageWrite(service,'task',{...guard,...op,requestId:'old'}),/已变化/);
});

test('原生会话的实际命令脚本在调用 CLI 前核对位置，切换后旧会话不能继续写入',async t=>{
  const dir=mkdtempSync(resolve(tmpdir(),'scope-cli-'));
  const {service:fixture,tree}=setup();
  const command=resolve(dir,'probe.mjs');
  writeFileSync(command,"console.log('probe-cli-started')");
  const host=mockHost();
  const binding={command,applicationSnapshot:()=>app,requireBound:async()=>({openId:'owner'}),close(){}};
  let prompted=false;
  host.sessionController.prompt=async request=>{
    host.emit(request.sessionId,'turn/start');
    prompted=true;
    return {accepted:true};
  };
  const runtime=await startRuntime({dataDir:dir,port:0,host,env:{RESEARCH_MODE:'native'},
    binding,directories:fixture.directories,queuedDocuments:{}});
  t.after(async()=>{await runtime.close();rmSync(dir,{recursive:true,force:true});});
  const {service}=runtime;
  const select=token=>service.setFeishuSettings({rootName:root.rootName,folderUrl:'https://example.feishu.cn/drive/folder/'+token});
  select(root.folderToken);
  const task=await service.createAuthorized(companyTaskInput(input));
  await until(()=>prompted);
  const meta=service.store.terminal(service.require(task.id).terminalId);
  const run=(...args)=>promisify(execFile)(process.execPath,[meta.larkClientPath,...args]);
  const denied=error=>!error.stdout && /LARK_WRITE_REJECTED/.test(error.stderr);
  await assert.rejects(run('docs','+create','--parent-token','wrong'),denied);
  await assert.rejects(run('docs','+update','--doc',doc('oldOne').url),denied);
  assert.match((await run('docs','+update','--doc',doc('one').url)).stdout,/probe-cli-started/);
  tree.group=[];
  assert.match((await run('drive','+create-folder','--folder-token','group','--name','公司档案')).stdout,/probe-cli-started/);
  tree.group=[folder('profiles','公司档案')];
  await assert.rejects(run('drive','+create-folder','--folder-token','group','--name','公司档案'),denied);
  select('different');
  await assert.rejects(run('docs','+create','--parent-token','profiles'),denied);
});
