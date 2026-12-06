import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ServiceError } from './service-error.mjs';
import { library, libraryKey, listDriveFolder } from './industry.mjs';
import { cloudPublications } from './cloud-publications.mjs';
import { analysisLibrary, analysisKey, ANALYSIS_FOLDER_NAME } from './analysis.mjs';
import { matchingFolders } from './folder-identity.mjs';
import { matchingLibraryFolders } from './library-directory-names.mjs';
import { LEGACY_MATERIAL_DIRECTORY, configuredMaterialDirectory, isDefaultMaterialDirectory, materialDirectoryNames } from './material-directory-names.mjs';
import { actualFolders, companyTrackingChildren } from './company-tracking-folders.mjs';
import { canonicalDocumentUrl, documentScope, documentOperationKey, documentResourceKey, documentTaskKind } from './document-deletion-state.mjs';
import { OPENAPI_TRASH_PROTOCOL, serializeTrash, trashTarget } from './cloud-trash.mjs';

export const documentKind=z.enum(['company','internal','analysis','daily','weekly']);
export const documentDeletionInput=z.object({target:z.string().min(1).max(4000),scope:z.string().min(1).max(4000),confirmation:z.string().regex(/^[a-f0-9]{64}$/),confirmed:z.literal(true)}).strict();
function resource(url){
  let parsed;try{parsed=new URL(url);}catch{throw new ServiceError(409,'文档链接无法验证，未执行删除');}
  const match=/^\/(docx|docs|file)\/([A-Za-z0-9_-]{1,200})\/?$/.exec(parsed.pathname);
  if(parsed.protocol!=='https:'||parsed.username||parsed.password||parsed.port||!/(^|\.)(feishu\.cn|larksuite\.com)$/.test(parsed.hostname)||!match)throw new ServiceError(409,'只支持回收已确认的飞书文档或上传副本');
  return {url:canonicalDocumentUrl(url),type:match[1]==='docs'?'doc':match[1],token:match[2]};
}
const sameFile=(file,target)=>!file.shortcut_info&&file.type===target.type&&file.token===target.token;
const openApiProof=OPENAPI_TRASH_PROTOCOL;
const tokenPattern=/^[A-Za-z0-9_-]{1,200}$/;
const isToken=value=>typeof value==='string'&&tokenPattern.test(value);
const reconcilable=doc=>doc.taskId===undefined&&doc.trashState==='attempted'||doc.trashState==='succeeded'&&(doc.taskId===undefined||isToken(doc.taskId));
const appFields=['mode','profile','appId','ownerOpenId'];
const appIdentity=app=>appFields.map(field=>app[field]??null);
const changedScope=()=>new ServiceError(409,'飞书账号或存储位置已变化，请重新打开删除确认');
const unprovenParent=()=>Object.assign(new ServiceError(409,'未能从当前飞书根目录确认文档所在目录，未执行删除'),{code:'DOCUMENT_PARENT_UNPROVEN'});
const unprovenDocument=()=>new ServiceError(409,'未能在已确认的飞书目录中找到原始文档，未执行删除');
function sameResource(url,target){try{return sameFile(resource(url),target);}catch{return false;}}
function visiblePlan(plan){
  const {deletionProof,...visible}=plan;
  return {...visible,documents:plan.documents.map(({parentPath,trashProtocol,trashState,taskId,...doc})=>doc)};
}
export class DocumentDeletions {
  constructor(service,{publicationRun}={}){this.service=service;this.run=publicationRun;this.busy=new Map();}
  scope(){return documentScope(this.service.feishuSettings(),this.service.binding?.applicationSnapshot?.());}
  context(kind,target,scope){
    documentKind.parse(kind);z.string().min(1).max(4000).parse(target);
    const s=this.service,root={...s.feishuSettings()},app={...s.binding?.applicationSnapshot?.()},storage=s.openApiStorage;
    if(scope!==documentScope(root,app))throw changedScope();
    if(!root.folderToken)throw new ServiceError(409,'请先确认飞书根目录，再核对要删除的文档');
    const normalized=canonicalDocumentUrl(target);
    const openApi=storage!==undefined||s.binding?.transport==='openapi';
    return {kind,target:normalized,scope,root,app,storage,openApi,key:documentOperationKey(scope,kind,normalized)};
  }
  assertContext(c){
    const current=this.context(c.kind,c.target,c.scope);
    if(c.openApi!==current.openApi||c.openApi&&(c.storage!==current.storage||appFields.some(field=>c.app[field]!==current.app[field])))throw changedScope();
  }
  async authorize(c){
    this.assertContext(c);
    const bound=await this.service.binding.requireBound(c.app);this.assertContext(c);
    if(c.openApi&&(!c.app.appId||!c.app.ownerOpenId||bound?.bound!==true||bound.openId!==c.app.ownerOpenId))throw new ServiceError(428,'请恢复原飞书应用和账号的授权后重试');
    if(bound?.deletionReady===false||c.openApi&&bound.deletionReady!==true){const e=new ServiceError(428,'当前应用尚未获得删除云文档的授权，请补充删除授权后重试');e.code='FEISHU_DELETE_SCOPE_REQUIRED';throw e;}
    if(c.openApi&&typeof c.storage?.drive?.list!=='function')throw new ServiceError(503,'未配置同账号的飞书目录读取，未使用其他授权');
  }
  async list(c,parent){
    this.assertContext(c);
    if(c.openApi){
      // Use the complete direct Drive listing, not the link-enriched projection used for cards.
      const files=await c.storage.drive.list(c.app,parent);this.assertContext(c);
      if(!Array.isArray(files)||files.some(f=>!isToken(f?.token)||typeof f.type!=='string'||f.parent_token!==undefined&&f.parent_token!==parent)){
        throw new ServiceError(409,'目录尚未读取完整，不能确认删除范围，请稍后重试');
      }
      return files;
    }
    const result=await listDriveFolder(this.run,c.app,parent,{command:this.service.binding.command});this.assertContext(c);
    if(result.truncated)throw new ServiceError(409,'目录尚未读取完整，不能确认删除范围，请稍后重试');return result.files;
  }
  async roots(c,{nested=true}={}){
    const {flat,nested:grouped,parent}=await companyTrackingChildren(token=>this.list(c,token),c.root.folderToken,{nested});
    const direct=actualFolders(flat);
    const paths=new Map([
      ...direct.map(f=>[f,[c.root.folderToken,f.token]]),
      ...grouped.map(f=>[f,[c.root.folderToken,parent.token,f.token]]),
    ]);
    return {direct,folders:[...direct,...grouped],paths};
  }
  async internalParents(c,task,{requireReceiptParent=true}={}){
    const directory=task?.internal?.directoryName??LEGACY_MATERIAL_DIRECTORY;
    const {direct,folders,paths}=await this.roots(c,{nested:isDefaultMaterialDirectory(directory)});
    const proven=task?.publication?.materialFolderToken??task?.internalFolders?.materialFolderToken;
    const materials=proven?folders.filter(f=>f.token===proven):materialDirectoryNames(directory).flatMap(name=>matchingFolders(folders,name));
    if(requireReceiptParent&&proven&&!materials.length)throw new ServiceError(409,'其他资料目录与当前根目录不一致，未执行删除');
    const roles={transcript:[],minutes:[],source:[]};
    for(const material of materials){
      const children=actualFolders(await this.list(c,material.token));
      for(const [role,name] of [['transcript','逐字稿'],['minutes','会议纪要'],['source','原始资料']]){
        roles[role].push(...matchingFolders(children,name).map(f=>[...paths.get(material),f.token]));
      }
    }
    // Older receipts used a direct root child for the transcript directory.
    const legacy=task?.publication?.reportFolderToken;
    if(!proven&&legacy)for(const f of direct.filter(f=>f.token===legacy))roles.transcript.push(paths.get(f));
    return roles;
  }
  async pathState(c,doc,path){
    if(!Array.isArray(path)||path.length<2||path.length>4||path[0]!==c.root.folderToken||path.at(-1)!==doc.parent||
       !path.every(isToken)||new Set(path).size!==path.length||path.includes(doc.token)||!sameResource(doc.url,doc))throw unprovenParent();
    for(let i=1;i<path.length;i++){
      if(!(await this.list(c,path[i-1])).some(f=>sameFile(f,{type:'folder',token:path[i]})))throw unprovenParent();
    }
    return (await this.list(c,doc.parent)).some(f=>sameFile(f,doc));
  }
  async findDocument(c,wanted,paths){
    const seen=new Set();
    for(const path of paths){
      const parent=path.at(-1);
      if(!c.openApi&&seen.has(parent))continue;
      seen.add(parent);
      const doc={...wanted,parent};
      if(c.openApi){
        if(await this.pathState(c,doc,path))return {...doc,parentPath:path};
      }else if((await this.list(c,parent)).some(f=>sameFile(f,doc)))return doc;
    }
    if(c.openApi)throw unprovenDocument();
  }
  async publications(c,kind){
    this.assertContext(c);
    const result=await cloudPublications(this.service,kind,{refresh:true,run:this.run,storage:c.storage});
    this.assertContext(c);return result;
  }
  related(task,c,plan){
    if(!task.feishuRoot||documentScope(task.feishuRoot,task.feishuApp)!==c.scope)return false;
    if(c.kind!=='company')return documentTaskKind(task)===c.kind&&(task.id===c.target||task.id===plan?.taskId||[task.publication?.url,task.analysisReport?.url].some(url=>url&&plan?.aliases?.includes(canonicalDocumentUrl(url))));
    return Boolean(plan?.companyName&&[task.industry,task.briefing,task.internal?.research,task.analysis].some(v=>v?.companies?.includes(plan.companyName)));
  }
  idle(c,plan){
    const s=this.service;
    if(s.store.list().filter(t=>this.related(t,c,plan)).some(t=>s.active.has(t.id)||s.queue.some(j=>j.id===t.id)||['queued','running'].includes(t.status)||t.publication?.status==='publishing'||t.terminalId&&s.store.terminal(t.terminalId)?.activity==='working'||s.notifications?.active?.has(t.id)||s.internalNotifications?.active?.has(t.id)||s.internalReconciliation?.active.has(t.id)))throw new ServiceError(409,'关联资料仍在调研、保存或核对，请完成或停止任务后再删除');
  }
  async preview(kind,target,scope){
    const c=this.context(kind,target,scope),old=this.service.store.setting(c.key);
    return visiblePlan(old??await this.buildPreview(c,target));
  }
  async buildPreview(c,target){
    const {kind,scope}=c,s=this.service;
    await this.authorize(c);
    let plan;
    if(kind==='company'){
      const index=library(s.store,c.root,c.app),company=index.companies.find(v=>canonicalDocumentUrl(v.url)===c.target);
      if(!company)throw new ServiceError(404,'当前全量信息中没有此公司资料');
      plan={companyName:company.name,title:company.name,aliases:[c.target],documents:[]};this.idle(c,plan);
      const {folders,paths}=await this.roots(c);
      // A shortcut does not prove the target is actually within this root.
      if(!index.folderToken||!matchingLibraryFolders(folders).has(index.folderToken))throw new ServiceError(409,'全量信息目录未确认，未执行删除');
      const wanted={...resource(company.url),label:'公司资料 · '+company.name};
      if(c.openApi&&sameResource(index.manifestUrl,wanted))throw new ServiceError(409,'公司资料不能使用共享索引文档，未执行删除');
      const doc=await this.findDocument(c,wanted,folders.filter(f=>f.token===index.folderToken).map(f=>paths.get(f)));
      if(doc)plan.documents.push(doc);
    }else if(kind==='internal'){
      const local=s.store.list().find(t=>t.internal&&t.id===target&&documentScope(t.feishuRoot,t.feishuApp)===scope);
      const remote=await this.publications(c,'internal');
      const task=local??remote.items.find(t=>t.id===target);
      if(!task)throw new ServiceError(404,'当前目录中没有此资料');
      plan={taskId:local?.id,title:task.publication?.sourceTitle??task.internal.sourceLabel??task.direction,aliases:task.publication?.url?[canonicalDocumentUrl(task.publication.url)]:[],documents:[],protectedShared:false};this.idle(c,plan);
      const roleParents=await this.internalParents(c,task);
      const candidates=[['transcript','逐字稿',task.publication?.url],['minutes','会议纪要',task.publication?.minutesUrl],...(task.internal.sourceType==='local'?[['source','已上传的原始副本',task.publication?.sourceMaterialUrl]]:[])];
      const others=s.store.list().filter(t=>t.internal&&t.id!==task.id&&documentScope(t.feishuRoot,t.feishuApp)===scope&&canonicalDocumentUrl(t.publication?.url)!==canonicalDocumentUrl(task.publication?.url));
      for(const [role,label,url] of candidates){
        if(!url)continue;
        if(!task.remoteOnly&&task.internal.sourceType==='url'&&canonicalDocumentUrl(url)===canonicalDocumentUrl(task.internal.source))continue;
        const wanted={...resource(url),label};
        if(c.openApi&&!task.remoteOnly&&task.internal.sourceType==='url'&&sameResource(task.internal.source,wanted))continue;
        if(role!=='transcript'&&others.some(t=>[t.publication?.url,t.publication?.minutesUrl,t.publication?.sourceMaterialUrl].some(v=>v&&(canonicalDocumentUrl(v)===wanted.url||c.openApi&&sameResource(v,wanted))))){plan.protectedShared=true;continue;}
        if(c.openApi&&plan.documents.some(d=>sameFile(d,wanted)))continue;
        const doc=await this.findDocument(c,wanted,roleParents[role]);
        if(doc&&!plan.documents.some(d=>d.url===wanted.url))plan.documents.push(doc);
      }
    }else{
      let local=s.store.list().find(t=>documentTaskKind(t)===kind&&documentScope(t.feishuRoot,t.feishuApp)===scope&&(t.id===c.target||[t.publication?.url,t.analysisReport?.url].some(url=>url&&canonicalDocumentUrl(url)===c.target)));
      const index=kind==='analysis'?analysisLibrary(s.store,c.root,c.app):null;
      const remote=index?null:await this.publications(c,kind);this.assertContext(c);
      const report=index?.reports.find(r=>canonicalDocumentUrl(r.url)===c.target||r.taskId===c.target);
      if(!local&&report?.taskId)local=s.store.list().find(t=>t.id===report.taskId&&documentTaskKind(t)===kind&&documentScope(t.feishuRoot,t.feishuApp)===scope);
      const task=local??remote?.items.find(t=>t.id===c.target||canonicalDocumentUrl(t.publication?.url)===c.target);
      if(!task&&!report)throw new ServiceError(404,'当前目录中没有此报告');
      const url=report?.url??task?.analysisReport?.url??task?.publication?.url;
      plan={taskId:local?.id,title:report?.title??task.direction,aliases:url?[canonicalDocumentUrl(url)]:[],documents:[]};this.idle(c,plan);
      const label=kind==='analysis'?'友商分析':kind==='daily'?'日报':'周报';
      if(url){
        if(index?.manifestUrl&&canonicalDocumentUrl(index.manifestUrl)===canonicalDocumentUrl(url))throw new ServiceError(409,'报告不能使用共享索引文档，未执行删除');
        const {folders,paths}=await this.roots(c);
        const parents=matchingFolders(folders,kind==='analysis'?ANALYSIS_FOLDER_NAME:label);
        const proven=kind==='analysis'?task?.publication?.analysisFolderToken??index?.folderToken:task?.publication?.reportFolderToken;
        if(proven&&!parents.some(f=>f.token===proven))throw new ServiceError(409,'报告目录与当前根目录不一致，未执行删除');
        const wanted={...resource(url),label};
        if(c.openApi&&sameResource(index?.manifestUrl,wanted))throw new ServiceError(409,'报告不能使用共享索引文档，未执行删除');
        const doc=await this.findDocument(c,wanted,parents.filter(f=>!proven||f.token===proven).map(f=>paths.get(f)));
        if(doc)plan.documents.push(doc);
      }
    }
    this.assertContext(c);
    plan.documents.sort((a,b)=>a.url.localeCompare(b.url));
    const proof=c.openApi?{deletionProof:{protocol:openApiProof,app:appIdentity(c.app)}}:{};
    const confirmation=createHash('sha256').update(JSON.stringify({kind,target:c.target,scope,documents:plan.documents,aliases:plan.aliases,...proof})).digest('hex');
    return {...plan,...proof,kind,target:c.target,scope,status:'ready',confirmation};
  }
  async legacyPaths(c,plan){
    // An exact saved folder token can still be proven if that folder was renamed.
    // Only descend farther in material folders from scoped receipts/configuration.
    const {paths}=await this.roots(c),observed=[...paths.values()];
    if(c.kind!=='internal'||plan.documents.every(doc=>!isToken(doc.taskId)||observed.some(path=>path.at(-1)===doc.parent)))return observed;
    const store=this.service.store;
    const task=store.list().find(t=>t.id===plan.taskId&&t.internal&&documentScope(t.feishuRoot,t.feishuApp)===c.scope);
    const fallback={internal:{directoryName:configuredMaterialDirectory(store)}};
    const roles=await this.internalParents(c,task??fallback,{requireReceiptParent:false});
    return [...observed,...Object.values(roles).flat()];
  }
  async reconcileLegacy(c,plan){
    // Old plans are not a dispatch authorization. Re-read only the established
    // layout and require a unique observed chain to the exact saved parent.
    if(!plan.documents.some(doc=>isToken(doc.taskId)))return false;
    const paths=await this.legacyPaths(c,plan);
    const polled=[];
    for(const doc of plan.documents){
      if(!isToken(doc.taskId))continue;
      const matches=[...new Map(paths.filter(path=>path.at(-1)===doc.parent).map(path=>[JSON.stringify(path),path])).values()];
      if(matches.length!==1)continue;
      const [path]=matches;
      try{await this.pathState(c,doc,path);}catch(error){if(error?.code==='DOCUMENT_PARENT_UNPROVEN')continue;throw error;}
      this.assertContext(c);this.idle(c,plan);
      // Poll the original task even if the older transport had marked it done.
      // With no write protocol or verifyPresent callback this cannot dispatch.
      const {type,token,parent,taskId}=doc;
      const assertCurrent=()=>{this.assertContext(c);this.idle(c,plan);};
      if(await trashTarget(this.service,c.app,{type,token,parent,taskId},()=>{},{assertCurrent}))polled.push({doc,path});
    }
    for(const {doc,path} of polled)if(await this.pathState(c,doc,path))return false;
    return polled.length===plan.documents.length;
  }
  async executeOpenApi(c,plan,persist){
    if(plan.deletionProof===undefined){
      return await this.reconcileLegacy(c,plan)?null:{status:'pending',message:'旧删除记录尚未确认；未重新发起删除，请核对原飞书目录。'};
    }
    if(plan.deletionProof?.protocol!==openApiProof||plan.documents.some(d=>d.trashProtocol!==openApiProof))throw unprovenParent();
    if(JSON.stringify(plan.deletionProof.app)!==JSON.stringify(appIdentity(c.app)))throw changedScope();
    // Fail before any dispatch if another document's confirmed parent is no
    // longer reachable. Absence before the first dispatch never counts as deletion.
    for(const doc of plan.documents){
      if(doc.trashState==='failed')throw new ServiceError(503,'飞书拒绝或未完成删除，请在飞书中核对目录');
      const ready=doc.trashState==='ready'&&!doc.done&&doc.taskId===undefined;
      const polling=doc.trashState==='polling'&&isToken(doc.taskId);
      if(!ready&&!polling&&!reconcilable(doc))throw unprovenParent();
      const present=await this.pathState(c,doc,doc.parentPath);
      if(!present&&doc.trashState==='ready')throw unprovenDocument();
    }
    const assertCurrent=()=>{this.assertContext(c);this.idle(c,plan);};
    assertCurrent();persist();
    for(const doc of plan.documents){
      assertCurrent();
      const verified=await trashTarget(this.service,c.app,doc,persist,{assertCurrent,verifyPresent:async candidate=>{
        if(!sameFile(candidate,doc)||candidate.parent!==doc.parent||!await this.pathState(c,doc,doc.parentPath))throw unprovenDocument();
        assertCurrent();return true;
      }});
      assertCurrent();
      if(!verified)return {status:'pending',message:'飞书正在处理删除，请稍后继续核对。'};
      if(!reconcilable(doc))throw unprovenParent();
    }
    for(const doc of plan.documents){
      if(await this.pathState(c,doc,doc.parentPath))return {status:'pending',message:'正在等待飞书目录确认删除，请稍后继续核对。'};
      if(doc.trashState!=='succeeded')return {status:'pending',message:'目标已不在原目录，但飞书未证实已移入回收站；不会重新发起删除。'};
    }
    return null;
  }
  remove(kind,input){const data=documentDeletionInput.parse(input);return serializeTrash(this.service,()=>this.commit(kind,data));}
  async commit(kind,data){
    const c=this.context(kind,data.target,data.scope),s=this.service;await this.authorize(c);
    let plan=s.store.setting(c.key);if(plan?.status==='deleted')return {status:'deleted'};
    if(!c.openApi&&(plan?.deletionProof!==undefined||plan?.documents.some(d=>d.trashProtocol!==undefined)))throw new ServiceError(503,'需要原有飞书 OpenAPI 授权核对此删除，未使用其他授权');
    if(!plan){
      plan=await this.buildPreview(c,data.target);
      if(plan.confirmation!==data.confirmation)throw new ServiceError(409,'文档范围已变化，请重新核对后确认');
      plan={...plan,status:'pending',documents:plan.documents.map(d=>({...d,done:false,...c.openApi&&{trashProtocol:openApiProof,trashState:'ready'}}))};
    }else if(plan.confirmation!==data.confirmation)throw new ServiceError(409,'删除确认已变化，请重新打开确认窗口');
    this.idle(c,plan);
    const persist=()=>{s.store.saveSetting(c.key,plan);if(plan.taskId)s.store.saveSetting(documentOperationKey(c.scope,kind,plan.taskId),plan);for(const url of plan.aliases)s.store.saveSetting(documentResourceKey(c.root,c.app,url),c.key);};
    if(!c.openApi)persist();
    this.busy.set(c.key,{id:plan.taskId??'document-deletion',title:'删除资料 · '+plan.title,kind,reason:'uploading',canOpenSession:false});
    try{
      if(c.openApi){
        const pending=await this.executeOpenApi(c,plan,persist);if(pending)return pending;
        this.assertContext(c);this.idle(c,plan);
        for(const doc of plan.documents)doc.done=true;
      }else{
        for(const doc of plan.documents){
          this.context(kind,data.target,data.scope);this.idle(c,plan);
          if(!(await this.list(c,doc.parent)).some(f=>sameFile(f,doc))){doc.done=true;persist();continue;}
          if(!await trashTarget(s,c.app,doc,persist))return {status:'pending',message:'飞书正在处理删除，请稍后继续核对。'};
        }
        for(const doc of plan.documents)if((await this.list(c,doc.parent)).some(f=>sameFile(f,doc)))return {status:'pending',message:'正在等待飞书目录确认删除，请稍后继续核对。'};
      }
      this.assertContext(c);plan.status='deleted';plan.deletedAt=new Date().toISOString();
      s.store.transaction(()=>{persist();if(kind==='company'){const current=library(s.store,c.root,c.app);s.store.saveSetting(libraryKey(c.root,c.app),{...current,companies:current.companies.filter(v=>canonicalDocumentUrl(v.url)!==c.target)});}if(kind==='analysis'){const current=analysisLibrary(s.store,c.root,c.app);s.store.saveSetting(analysisKey(c.root,c.app),{...current,reports:current.reports.filter(v=>!plan.aliases.includes(canonicalDocumentUrl(v.url)))});}});
      s.store.runtimeLog('document.deleted',{phase:'cloud_write',status:'completed'});return {status:'deleted'};
    }finally{this.busy.delete(c.key);}
  }
  blockers(){return [...this.busy.values()];}
  async close(){await this.service.trashChain;}
}
