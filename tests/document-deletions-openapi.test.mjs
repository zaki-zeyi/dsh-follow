import test from 'node:test';
import assert from 'node:assert/strict';
import { DocumentDeletions } from '../server/document-deletions.mjs';
import { FeishuOpenApiStorage } from '../server/feishu-openapi-storage.mjs';
import { library, libraryKey } from '../server/industry.mjs';
import { analysisKey, analysisLibrary } from '../server/analysis.mjs';
import { publicationCacheKey } from '../server/cloud-publications.mjs';
import { documentRemoved, documentScope, documentOperationKey } from '../server/document-deletion-state.mjs';

const home='https://fixture.feishu.cn';
const url=(token,kind='docx')=>`${home}/${kind}/${token}`;
const folder=(name,token)=>({name,token,type:'folder'});
const doc=(token,hasUrl=true)=>({name:token,token,type:'docx',...(hasUrl&&{url:url(token)})});
const shortcut=(name,target,kind)=>({name,token:'Shortcut'+target,type:'shortcut',url:url(target),shortcut_info:{target_token:target,target_type:kind}});
const ok=data=>Response.json({code:0,data});
const companyUrl=url('Company'),analysisUrl=url('AnalysisReport'),dayUrl=url('Day'),weekUrl=url('Week');
const confirmation='f'.repeat(64);

function fixture(){
  const files={
    Root:[folder('公司追踪','Tracking'),folder('日报','Daily')],
    Tracking:[folder('全量信息','Library'),folder('其他资料','Materials'),folder('友商分析','Analysis'),folder('周报','Weekly')],
    Library:[doc('Company',false),doc('CompanyManifest'),doc('Unrelated')],
    Materials:[folder('逐字稿','Transcripts'),folder('会议纪要','MinutesFolder'),folder('原始资料','Uploads')],
    Transcripts:[doc('Transcript'),doc('OtherTranscript')],MinutesFolder:[doc('Minutes')],Uploads:[{name:'Original',token:'Upload',type:'file'}],
    Analysis:[doc('AnalysisReport'),doc('AnalysisManifest')],Daily:[doc('Day',false),doc('OtherDay')],Weekly:[doc('Week')],
  };
  const root={folderToken:'Root',folderUrl:url('Root','drive/folder')};
  const app={mode:'custom',profile:'test-profile',appId:'cli_fake',ownerOpenId:'ou_owner'};
  const scope=documentScope(root,app),calls=[],settings=new Map(),locals=[];
  const hooks={};
  const binding={transport:'openapi',applicationSnapshot:()=>app,requireBound:async selected=>{
    assert.deepEqual(selected,app);return {bound:true,openId:app.ownerOpenId,deletionReady:true,...hooks.bound};
  },json(){assert.fail('unexpected CLI binding.json');}};
  const store={
    setting:key=>structuredClone(settings.get(key)),
    saveSetting(key,value){settings.set(key,structuredClone(value));hooks.save?.(key,value);},
    list:()=>locals,transaction:fn=>fn(),runtimeLog(){},
  };
  const removeToken=token=>{for(const parent of Object.keys(files))files[parent]=files[parent].filter(f=>f.token!==token);};
  const storage=new FeishuOpenApiStorage(async selected=>{
    assert.deepEqual(selected,app);return 'fake-user-token';
  },{fetch:async(href,request)=>{
    const u=new URL(href),path=u.pathname.replace('/open-apis/drive/v1','');
    assert.equal(u.origin,'https://open.feishu.cn');assert.equal(request.headers.Authorization,'Bearer fake-user-token');
    if(request.method==='GET'&&path==='/files'){
      const parent=u.searchParams.get('folder_token'),page=u.searchParams.get('page_token');
      assert.ok(parent,'only the selected root and descendants may be listed');
      calls.push({list:parent,page});
      const entries=()=> (files[parent]??[]).map(f=>({parent_token:parent,...f}));
      if(hooks.list){const result=await hooks.list(parent,page,entries);if(result)return result;}
      return ok({files:entries(),has_more:false});
    }
    if(request.method==='POST'&&path==='/metas/batch_query'){
      const [{doc_token,doc_type}]=JSON.parse(request.body).request_docs;
      calls.push({metadata:doc_token});return ok({metas:[{doc_token,doc_type,title:doc_token,url:url(doc_token)}]});
    }
    if(request.method==='DELETE'&&path.startsWith('/files/')){
      const token=path.split('/').at(-1),type=u.searchParams.get('type');
      assert.equal(u.searchParams.get('async'),'true');
      calls.push({trash:token,type});
      if(hooks.trash)return hooks.trash(token);
      removeToken(token);return ok({});
    }
    if(request.method==='GET'&&path==='/files/task_check'){
      const id=u.searchParams.get('task_id');calls.push({poll:id});
      if(hooks.poll)return hooks.poll(id);
      assert.fail('unexpected asynchronous status query');
    }
    assert.fail(`unexpected fixture API: ${request.method} ${path}`);
  }});
  const service={store,binding,openApiStorage:storage,cloudOnly:true,feishuSettings:()=>root,active:new Map(),queue:[]};
  const build=()=>new DocumentDeletions(service,{publicationRun:()=>assert.fail('unexpected publication/Drive CLI')});
  let deletions=build();
  const internal={id:'internal-test',status:'ready',direction:'internal material',feishuRoot:root,feishuApp:app,
    internal:{directoryName:'其他资料',sourceType:'local',source:'/fixture/meeting.mp4'},
    publication:{url:url('Transcript'),minutesUrl:url('Minutes'),sourceMaterialUrl:url('Upload','file'),materialFolderToken:'Materials'}};
  const analysis={id:'analysis-test',status:'ready',analysis:{},feishuRoot:root,feishuApp:app,analysisReport:{taskId:'analysis-test',title:'Analysis',url:analysisUrl},publication:{analysisFolderToken:'Analysis'}};
  const weekly={id:'weekly-test',status:'ready',direction:'Weekly',briefing:{kind:'weekly'},feishuRoot:root,feishuApp:app,publication:{url:weekUrl,reportFolderToken:'Weekly'}};
  locals.push(internal,analysis,weekly);
  store.saveSetting(libraryKey(root,app),{folderToken:'Library',manifestUrl:url('CompanyManifest'),companies:[{name:'Company',url:companyUrl}]});
  store.saveSetting(analysisKey(root,app),{folderToken:'Analysis',manifestUrl:url('AnalysisManifest'),reports:[analysis.analysisReport]});
  const key=(kind='company',target=companyUrl)=>documentOperationKey(scope,kind,target);
  const body=p=>({target:p.target,scope:p.scope,confirmation:p.confirmation,confirmed:true});
  const preview=(kind='company',target=companyUrl)=>deletions.preview(kind,target,scope);
  const remove=plan=>deletions.remove(plan.kind,body(plan));
  const writes=()=>calls.filter(c=>'trash' in c||'poll' in c);
  const old=(d={})=>{
    const plan={status:'pending',kind:'company',target:companyUrl,scope,confirmation,aliases:[companyUrl],title:'Company',
      documents:[{url:companyUrl,label:'Company',type:'docx',parent:'Library',token:'Company',done:false,...d}]};
    store.saveSetting(key(),plan);return plan;
  };
  return {files,root,scope,app,calls,hooks,store,service,storage,internal,analysis,weekly,locals,preview,remove,key,writes,old,removeToken,restart(){deletions=build();}};
}

test('OpenAPI covers all card kinds with storage refresh, exact raw paths, aliases and tombstones',async()=>{
  const f=fixture();
  f.locals.push({...f.internal,id:'unrelated-internal',publication:{url:url('OtherTranscript'),minutesUrl:'https://alias.larksuite.com/docx/Minutes'}});
  const p=await f.preview('internal',f.internal.id);
  assert.equal(p.protectedShared,true);assert.deepEqual(p.documents.map(d=>d.token),['Transcript','Upload']);
  assert.ok(p.documents.every(d=>!Object.hasOwn(d,'parentPath')&&!Object.hasOwn(d,'trashProtocol')));
  assert.equal((await f.remove(p)).status,'deleted');
  const saved=f.store.setting(f.key('internal',f.internal.id));
  assert.deepEqual(saved.documents.map(d=>d.parentPath),[
    ['Root','Tracking','Materials','Transcripts'],['Root','Tracking','Materials','Uploads'],
  ]);
  assert.ok(f.files.MinutesFolder.some(d=>d.token==='Minutes'));
  for(const [kind,target,token] of [['company',companyUrl,'Company'],['analysis',analysisUrl,'AnalysisReport'],['daily',dayUrl,'Day'],['weekly',f.weekly.id,'Week']]){
    const display=await f.preview(kind,target);assert.deepEqual(display.documents.map(d=>d.token),[token]);
    assert.equal((await f.remove(display)).status,'deleted');
  }
  assert.equal(f.store.setting(f.key('analysis',f.analysis.id)).status,'deleted');
  assert.deepEqual(library(f.store,f.root,f.app).companies,[]);
  assert.deepEqual(analysisLibrary(f.store,f.root,f.app).reports,[]);
  assert.equal(documentRemoved(f.store,f.root,f.app,weekUrl),true);
  assert.ok(f.store.setting(publicationCacheKey(f.root,f.app,'daily')).items.some(t=>t.publication.url===dayUrl));
  assert.ok(f.calls.some(c=>c.metadata==='Day'));assert.ok(!f.calls.some(c=>c.metadata==='Company'));
  assert.deepEqual(f.writes(),[
    {trash:'Transcript',type:'docx'},{trash:'Upload',type:'file'},{trash:'Company',type:'docx'},
    {trash:'AnalysisReport',type:'docx'},{trash:'Day',type:'docx'},{trash:'Week',type:'docx'},
  ]);
});

test('OpenAPI card projection cannot prove a daily folder shortcut or a doc shortcut',async()=>{
  const f=fixture();
  f.files.Root=[folder('公司追踪','Tracking'),shortcut('日报','Daily','folder')];
  await assert.rejects(f.preview('daily',dayUrl),e=>e.status===409);
  assert.ok(f.store.setting(publicationCacheKey(f.root,f.app,'daily')).items.some(t=>t.publication.url===dayUrl));
  f.files.Library=[shortcut('Company','Company','docx')];
  await assert.rejects(f.preview(),e=>e.status===409);
  f.files.Library=[{...doc('Company'),type:'file'}];
  await assert.rejects(f.preview(),e=>e.status===409);
  f.files.Library=[{...doc('Company'),parent_token:'OtherRoot'}];
  await assert.rejects(f.preview(),e=>e.code==='FEISHU_DRIVE_LIST_INCOMPLETE');
  assert.deepEqual(f.writes(),[]);assert.equal(f.store.setting(f.key()),undefined);
});

test('OpenAPI proof reads all Drive pages and rejects uncertain listings',async()=>{
  const f=fixture();
  f.hooks.list=(parent,page,entries)=>parent!=='Library'?undefined:page===null
    ?ok({files:entries().slice(1),has_more:true,next_page_token:'next-page'})
    :ok({files:entries().slice(0,1),has_more:false});
  assert.equal((await f.preview()).documents[0].token,'Company');
  assert.ok(f.calls.some(c=>c.list==='Library'&&c.page==='next-page'));
  f.hooks.list=(parent)=>parent==='Library'?ok({files:[],has_more:true}):undefined;
  await assert.rejects(f.preview(),e=>e.code==='FEISHU_DRIVE_LIST_INCOMPLETE');
  assert.deepEqual(f.writes(),[]);
});

test('OpenAPI confirmation covers the chain; reparenting the same immutable parent requires a new preview',async()=>{
  const f=fixture(),p=await f.preview();
  f.files.Root.push(f.files.Tracking.shift());
  const moved=await f.preview();
  assert.equal(moved.documents[0].parent,p.documents[0].parent);
  assert.notEqual(moved.confirmation,p.confirmation);
  await assert.rejects(f.remove(p),e=>e.status===409);
  assert.deepEqual(f.writes(),[]);assert.equal(f.store.setting(f.key()),undefined);
});

test('OpenAPI dispatch re-verifies root ancestry after durable pending plan, not only the known parent token',async()=>{
  const f=fixture(),p=await f.preview();
  f.hooks.save=(key,value)=>{
    if(key===f.key()&&value.status==='pending'){
      f.files.Root=[shortcut('公司追踪','Tracking','folder')];
    }
  };
  await assert.rejects(f.remove(p),e=>e.status===409);
  assert.equal(f.store.setting(f.key()).documents[0].trashState,'ready');
  assert.equal(documentRemoved(f.store,f.root,f.app,companyUrl),false);
  assert.ok(f.files.Library.some(d=>d.token==='Company'));assert.deepEqual(f.writes(),[]);
});

test('OpenAPI immediately before dispatch checks exact app mode, even when the external scope did not change',async()=>{
  const f=fixture(),p=await f.preview();
  f.hooks.save=(key,value)=>{
    if(key===f.key()&&value.documents[0].trashState==='attempted')f.app.mode='default';
  };
  await assert.rejects(f.remove(p),e=>e.status===409);
  assert.equal(documentScope(f.root,f.app),f.scope);
  assert.equal(f.store.setting(f.key()).status,'pending');
  f.restart();await assert.rejects(f.remove(p),e=>e.status===409);
  assert.deepEqual(f.writes(),[]);
});

test('OpenAPI never dispatches if an associated job becomes active during re-verification',async()=>{
  const f=fixture(),p=await f.preview('weekly',f.weekly.id),key=f.key('weekly',f.weekly.id);
  f.hooks.list=parent=>{
    if(parent==='Weekly'&&f.store.setting(key)?.status==='pending')f.service.active.set(f.weekly.id,{});
  };
  await assert.rejects(f.remove(p),e=>e.status===409);
  assert.deepEqual(f.writes(),[]);
  assert.equal(f.store.setting(key).documents[0].trashState,'ready');
});

test('OpenAPI final proof rechecks ancestor edges after poll; a pending plan cannot use CLI on restart',async()=>{
  const f=fixture(),p=await f.preview();
  f.hooks.trash=()=>ok({task_id:'job-company'});
  assert.equal((await f.remove(p)).status,'pending');
  assert.deepEqual(f.store.setting(f.key()).documents[0].parentPath,['Root','Tracking','Library']);
  assert.equal(f.store.setting(f.key()).documents[0].taskId,'job-company');
  f.restart();
  const pending=await f.preview();assert.equal(pending.documents[0].taskId,undefined);
  f.hooks.poll=()=>{
    f.removeToken('Company');f.files.Root=[shortcut('公司追踪','Tracking','folder')];return ok({status:'success'});
  };
  await assert.rejects(f.remove(pending),e=>e.code==='DOCUMENT_PARENT_UNPROVEN');
  assert.equal(documentRemoved(f.store,f.root,f.app,companyUrl),false);
  f.service.openApiStorage=undefined;delete f.service.binding.transport;
  await assert.rejects(f.remove(pending),e=>e.status===503);
  f.service.openApiStorage=f.storage;f.service.binding.transport='openapi';
  f.files.Root=[folder('公司追踪','Tracking')];
  assert.equal((await f.remove(pending)).status,'deleted');
  assert.deepEqual(f.writes(),[{trash:'Company',type:'docx'},{poll:'job-company'}]);
});

test('OpenAPI ambiguous unknown-ID delete is never replayed; even proven-parent absence is not a recycle receipt',async()=>{
  const f=fixture(),p=await f.preview();
  f.hooks.trash=()=>{throw new Error('ambiguous transport timeout');};
  assert.equal((await f.remove(p)).status,'pending');
  assert.equal(f.store.setting(f.key()).documents[0].trashState,'attempted');
  f.restart();
  f.hooks.list=(parent)=>parent==='Library'?ok({files:[],has_more:true}):undefined;
  await assert.rejects(f.remove(p),e=>e.code==='FEISHU_DRIVE_LIST_INCOMPLETE');
  assert.equal(documentRemoved(f.store,f.root,f.app,companyUrl),false);
  delete f.hooks.list;f.removeToken('Company');
  const unresolved=await f.remove(p);
  assert.equal(unresolved.status,'pending');
  assert.match(unresolved.message,/未证实已移入回收站/);
  assert.equal(documentRemoved(f.store,f.root,f.app,companyUrl),false);
  assert.deepEqual(f.writes(),[{trash:'Company',type:'docx'}]);
});

test('OpenAPI rejected task never establishes successful deletion, even if the document later leaves the directory',async()=>{
  const f=fixture(),p=await f.preview();
  f.hooks.trash=()=>ok({task_id:'job-company'});
  assert.equal((await f.remove(p)).status,'pending');
  f.hooks.poll=()=>ok({status:'fail'});
  await assert.rejects(f.remove(p),e=>e.status===503);
  f.removeToken('Company');
  await assert.rejects(f.remove(p),e=>e.status===503);
  assert.equal(documentRemoved(f.store,f.root,f.app,companyUrl),false);
  assert.deepEqual(f.writes(),[{trash:'Company',type:'docx'},{poll:'job-company'}]);
});

test('historical pending deletion polls only an existing task ID with an exact contained parent',async()=>{
  const f=fixture(),p=f.old({taskId:'old-company',done:true});
  f.files.Tracking.find(d=>d.token==='Library').name='Renamed';
  f.hooks.poll=()=>ok({status:'process'});
  assert.equal((await f.remove(p)).status,'pending');
  f.hooks.poll=()=>ok({status:'success'});
  assert.equal((await f.remove(p)).status,'pending');
  f.removeToken('Company');
  assert.equal((await f.remove(p)).status,'deleted');
  assert.deepEqual(f.writes(),[{poll:'old-company'},{poll:'old-company'},{poll:'old-company'}]);
});

test('historical pending deletion is held with no replay for a missing/invalid task ID or off-root saved parent',async()=>{
  for(const [taskId,reachable] of [[undefined,true],['invalid task id',true],['old-company',false]]){
    const f=fixture(),p=f.old({taskId,done:true});f.removeToken('Company');
    if(!reachable)f.files.Root=[shortcut('公司追踪','Tracking','folder')];
    assert.equal((await f.remove(p)).status,'pending');
    assert.deepEqual(f.writes(),[]);assert.equal(documentRemoved(f.store,f.root,f.app,companyUrl),false);
    assert.deepEqual(f.store.setting(f.key()),p);
  }
});

test('OpenAPI deletion fails closed if same-user grant, deletion scopes, or storage are missing',async()=>{
  const f=fixture();
  f.hooks.bound={openId:'ou_wrong'};
  await assert.rejects(f.preview(),e=>e.status===428);
  f.hooks.bound={deletionReady:false};
  await assert.rejects(f.preview(),e=>e.code==='FEISHU_DELETE_SCOPE_REQUIRED');
  delete f.hooks.bound;f.service.openApiStorage=undefined;
  await assert.rejects(f.preview(),e=>e.status===503);
  assert.deepEqual(f.calls,[]);
});
