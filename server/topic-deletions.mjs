import { OPENAPI_TRASH_PROTOCOL, serializeTrash, trashTarget, usesOpenApiTrash } from './cloud-trash.mjs';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ServiceError } from './service-error.mjs';
import { NESTED_TOPIC_FOLDERS, TOPIC_DIGEST_FOLDER, topicCards, topicScope, topicFolderKey, topicDeletionKey, topicDeletionResourceKey } from './topics.mjs';
import { cloudPublications } from './cloud-publications.mjs';
import { forgetTopicDirectory } from './feishu-directories.mjs';
import { folderName } from './folder-identity.mjs';
import { digestTitleDate, ownsLegacyDigestTopic } from './topic-digest-archive.mjs';

export const topicDeletionInput=z.object({scope:z.string().min(1).max(4000),confirmation:z.string().regex(/^[a-f0-9]{64}$/),confirmed:z.literal(true)}).strict();
const tokenPattern=/^[A-Za-z0-9_-]{1,200}$/;
const validToken=token=>typeof token==='string'&&tokenPattern.test(token);
const sameTarget=(a,b)=>a.type===b.type&&a.token===b.token;
const unverifiedChain=()=>new ServiceError(409,'无法确认专题文件仍在原飞书目录，请在飞书核对；未发起新的删除');
const pending=(id,message)=>({status:'pending',topicId:id,message});

// User-confirmed, scoped deletion plans. Preserve asynchronous task IDs across
// retries/restarts and keep the card until Drive confirms every target is gone.
export class TopicDeletions {
  constructor(service,{publicationRun}={}){this.service=service;this.publicationRun=publicationRun;this.chain=Promise.resolve();this.busy=new Map();}
  scope(){const s=this.service;return topicScope(s.feishuSettings(),s.binding?.applicationSnapshot?.());}
  context(id,scope=this.scope()){
    z.string().uuid().parse(id);
    if(scope!==this.scope())throw new ServiceError(409,'飞书账号或存储位置已变化，请重新打开删除确认');
    const s=this.service,root={...s.feishuSettings()},app={...s.binding?.applicationSnapshot?.()};
    return {id,scope,root,app,key:topicDeletionKey(root,app,id),openApi:usesOpenApiTrash(s),transport:s.binding?.transport};
  }
  assertCurrent(c){
    const selected=this.context(c.id,c.scope);
    if(c.openApi!==selected.openApi||c.transport!==selected.transport||c.openApi&&
       (['mode','appId','profile','ownerOpenId'].some(k=>c.app[k]!==selected.app[k])||c.root.folderToken!==selected.root.folderToken))
      throw new ServiceError(409,'飞书账号或存储位置已变化，请重新打开删除确认');
  }
  idle(c,targets=[]){
    const s=this.service;
    const folders=new Set(targets.filter(t=>t.type==='folder').map(t=>t.token));
    const tasks=s.store.list().filter(t=>t.topic&&topicScope(t.feishuRoot,t.feishuApp)===c.scope&&(t.topic.topicId===c.id||folders.has(t.topicLibrary?.folderToken??s.store.setting(topicFolderKey(t))?.folderToken)));
    if(tasks.some(t=>s.active.has(t.id)||s.queue.some(j=>j.id===t.id)||['queued','running'].includes(t.status)||t.publication?.status==='publishing'||t.terminalId&&s.store.terminal(t.terminalId)?.activity==='working'||s.notifications?.active?.has(t.id)))
      throw new ServiceError(409,'该专题有调研、保存或通知正在执行，请完成或停止任务后再删除');
  }
  async authorize(c){
    if(c.openApi&&c.transport!=='openapi')throw new ServiceError(428,'请恢复原飞书应用和账号的授权后重试');
    const bound=await this.service.binding.requireBound(c.app);this.assertCurrent(c);
    if(c.openApi?bound?.deletionReady!==true:bound?.deletionReady===false){const error=new ServiceError(428,'当前应用尚未获得删除云文档的授权，请补充删除授权后重新核对；尚未停止日报或删除文件');error.code='FEISHU_DELETE_SCOPE_REQUIRED';throw error;}
    if(c.openApi&&(!c.app.appId||!c.app.ownerOpenId||bound.appId!==c.app.appId||bound.openId!==c.app.ownerOpenId))
      throw new ServiceError(428,'请恢复原飞书应用和账号的授权后重试');
  }
  storage(c){
    if(!validToken(c.root.folderToken))throw new ServiceError(409,'请先确认飞书存储位置，再核对要删除的专题文件');
    const storage=this.service.openApiStorage;
    if(typeof storage?.files!=='function')throw new ServiceError(503,'未配置同账号的飞书目录读取，请恢复原飞书连接后重试');
    return storage;
  }
  async read(c){
    this.assertCurrent(c);
    // Don't let discovery follow shortcut paths outside the selected root or
    // seed topic anchors from those paths. Membership is still checked anew.
    const storage=c.openApi?{
      drive:this.storage(c).drive,
      files:async (_app,parent)=>(await this.listActual(c,parent)).filter(file=>file.type!=='shortcut'&&!file.shortcut_info),
    }:undefined;
    const result=await cloudPublications(this.service,'topic',{refresh:true,run:this.publicationRun,storage});
    this.assertCurrent(c);return result;
  }
  checkChain(c,target){
    const root=c.root.folderToken;
    if(!validToken(root)||!validToken(target.parent)||!validToken(target.token)||
       new Set([root,target.parent,target.token]).size!==3||!['folder','docx','doc'].includes(target.type)||
       (target.rootToken!==undefined||target.trashProtocol===OPENAPI_TRASH_PROTOCOL&&target.trashState==='ready')&&target.rootToken!==root)throw unverifiedChain();
  }
  async listActual(c,parent){
    this.assertCurrent(c);
    const files=await this.storage(c).files(c.app,parent);
    this.assertCurrent(c);
    if(!Array.isArray(files)||files.some(f=>!validToken(f?.token)||typeof f.type!=='string'||
      f.parent_token!==undefined&&f.parent_token!==parent||f.type==='shortcut'&&!validToken(f.shortcut_info?.target_token)))
      throw unverifiedChain();
    return files;
  }
  async verifyPresent(c,target,{forTrash=false}={}){
    this.checkChain(c,target);
    // The card and its URL(s) are useful for choosing a plan, not for
    // proving membership or disappearance. Never traverse a shortcut.
    const root=await this.listActual(c,c.root.folderToken);
    const parent=root.find(file=>!file.shortcut_info&&file.type==='folder'&&file.token===target.parent);
    if(!parent)throw unverifiedChain();
    const files=await this.listActual(c,target.parent);
    const actual=files.find(file=>!file.shortcut_info&&sameTarget(file,target));
    if(actual){
      // A separately managed digest archive can never be recycled as a topic.
      // A genuine legacy same-named topic remains eligible, but only if fresh
      // contents still distinguish it from the archive.
      if(forTrash&&actual.type==='folder'&&folderName(actual.name)===TOPIC_DIGEST_FOLDER&&
         NESTED_TOPIC_FOLDERS.includes(folderName(parent.name))){
        if(folderName(target.name)!==TOPIC_DIGEST_FOLDER)throw unverifiedChain();
        const contents=await this.listActual(c,target.token);
        if(contents.some(digestTitleDate)||!ownsLegacyDigestTopic(this.service.store,c.root,c.app,target.token,
          contents.filter(file=>!file.shortcut_info)))throw unverifiedChain();
      }
      return true;
    }
    if(files.some(file=>file.token===target.token||file.shortcut_info?.target_token===target.token))throw unverifiedChain();
    return false;
  }
  async preview(id,scope=this.scope()){
    const c=this.context(id,scope),s=this.service,old=s.store.setting(c.key);
    if(old)return {...old,targets:undefined};
    this.idle(c);await this.authorize(c);
    const remote=await this.read(c),card=topicCards(s,remote.items).find(t=>t.topic.topicId===id);
    if(!card)throw new ServiceError(404,'当前存储位置中没有此专题');
    if(card.deletion)throw new ServiceError(409,'该专题已有删除操作，请从原专题卡片继续核对');
    if(!c.root.folderToken&&(card.totalReport?.publication?.url||card.dailyReports.length))throw new ServiceError(409,'请先确认飞书存储位置，再核对要删除的专题文件');
    const urls=new Set([card.totalReport,...card.dailyReports].map(t=>t?.publication?.url).filter(Boolean));
    const matched=remote.items.filter(t=>t.topic.topicId===id||card.topicFolderToken&&t.topicFolderToken===card.topicFolderToken||urls.has(t.publication?.url));
    const folders=new Set(matched.map(t=>t.topicFolderToken).filter(Boolean));
    const files=remote.items.filter(t=>matched.includes(t)||folders.has(t.topicFolderToken)),targets=[];
    for(const file of files){
      if(file.topicFolderToken){
        if(!tokenPattern.test(file.topicFolderToken)||[c.root.folderToken,file.topicRootFolderToken].includes(file.topicFolderToken))throw new ServiceError(409,'专题目录尚未唯一确认，未执行删除');
        const target={type:'folder',token:file.topicFolderToken,parent:file.topicRootFolderToken,name:file.topic.question};
        const existing=targets.find(t=>sameTarget(t,target));
        if(!existing)targets.push(target);
        else if(c.openApi&&existing.parent!==target.parent)throw unverifiedChain();
      }else if(file.publication?.url){
        const url=new URL(file.publication.url),match=/^\/(docx|docs)\/([A-Za-z0-9_-]{1,200})\/?$/.exec(url.pathname);
        if(!match||!/(^|\.)(feishu\.cn|larksuite\.com)$/.test(url.hostname)||
           c.openApi&&(url.protocol!=='https:'||url.username||url.password||url.port))throw new ServiceError(409,'旧版专题文档类型无法确认，请先在飞书核对');
        targets.push({type:match[1]==='docx'?'docx':'doc',token:match[2],url:file.publication.url,
          ...(file.topicRootFolderToken?{parent:file.topicRootFolderToken}:{})});
      }
    }
    if(c.openApi){
      // Don't silently turn known cloud resources missing from the card read
      // into a local-only deletion. An actual verified chain is required.
      if(!targets.length&&(urls.size||card.topicFolderToken||card.topic.workflowVersion===468&&
        (card.topicLibrary?.folderToken||card.publication?.topicFolderToken)))throw unverifiedChain();
      for(const target of targets){
        target.rootToken=c.root.folderToken;
        if(!await this.verifyPresent(c,target))throw unverifiedChain();
        target.trashProtocol=OPENAPI_TRASH_PROTOCOL;target.trashState='ready';
      }
    }
    targets.sort((a,b)=>(a.type+':'+a.token).localeCompare(b.type+':'+b.token));
    const reports=[...new Set(files.map(t=>t.publication?.url).filter(Boolean))].sort();
    const confirmation=createHash('sha256').update(JSON.stringify({id,scope,targets,reports})).digest('hex');
    return {topicId:id,scope,question:card.topic.question,status:'ready',confirmation,totalCount:card.totalReport?.publication?.url?1:0,dailyCount:card.dailyReports.length,targets,
      ...(c.openApi?{trashProtocol:OPENAPI_TRASH_PROTOCOL}:{})};
  }
  remove(id,input){
    const data=topicDeletionInput.parse(input),job=this.chain.then(()=>serializeTrash(this.service,()=>this.commit(id,data)));this.chain=job.catch(()=>{});return job;
  }
  async json(c,args){
    let result;
    try{result=await this.service.binding.json(args,c.app);}catch{
      throw new ServiceError(503,'飞书删除结果未确认，请检查当前应用的删除权限、登录和网络后重试；已停止的日报不会重新启用');
    }
    if(result?.ok===false||result?.code&&Number(result.code)!==0)throw new ServiceError(503,'飞书未确认删除成功，请检查当前账号和应用的删除权限后重试');
    return result?.data??result;
  }
  async confirmOpenApi(c,targets,persist){
    for(const target of targets){
      if(target.trashState==='failed')throw new ServiceError(503,'飞书未完成删除，请在飞书中核对；专题日报已停止');
      this.assertCurrent(c);
      this.idle(c,targets);
      // Verify the parent even when the target is no longer visible. A stored
      // task ID still has to confirm recycling; disappearance is not a receipt.
      if(target.taskId!==undefined)await this.verifyPresent(c,target);
      const ready=await trashTarget(this.service,c.app,target,persist,{
        assertCurrent:()=>{this.assertCurrent(c);this.idle(c,targets);},
        verifyPresent:async identity=>{
          if(!sameTarget(target,identity)||target.parent!==identity.parent)throw unverifiedChain();
          const present=await this.verifyPresent(c,target,{forTrash:true});
          this.idle(c,targets);
          return present;
        },
      });
      this.assertCurrent(c);
      if(!ready)return pending(c.id,'飞书正在处理删除，专题日报已停止。请稍后点击“继续核对”。');
    }
    for(const target of targets){
      if(await this.verifyPresent(c,target))return pending(c.id,'正在等待飞书目录确认删除，请稍后继续核对。');
      if(target.trashState!=='succeeded')return pending(c.id,'目标已不在原目录，但飞书未证实已移入回收站；不会重新发起删除。');
      if(!target.done){target.done=true;persist();}
    }
  }
  async confirmLegacy(c,targets,persist){
    // Preserve the CLI flow, including its publication reads and retry rules.
    const remote=await this.read(c);
    const present=target=>remote.items.some(t=>target.type==='folder'?t.topicFolderToken===target.token:t.publication?.url===target.url);
    for(const target of targets){
      if(target.done)continue;
      if(!present(target)){target.done=true;persist();continue;}
      this.assertCurrent(c);
      const querying=Boolean(target.taskId);
      const response=await this.json(c,querying
        ?['drive','+task_result','--scenario','task_check','--task-id',target.taskId,'--as','user','--json']
        :['drive','+delete','--file-token',target.token,'--type',target.type,'--yes','--as','user','--json']);
      if(typeof response?.task_id==='string'&&response.task_id)target.taskId=response.task_id;
      persist();
      if(response?.failed||['failed','fail','failure'].includes(response?.status))throw new ServiceError(503,'飞书删除失败，请在飞书核对任务后重试；专题日报已停止');
      if(response?.deleted===true||querying&&response?.ready===true&&response?.status==='success')target.done=true;
      else if(!target.taskId)throw new ServiceError(503,'飞书尚未确认删除结果，请稍后重新核对；专题日报已停止');
      persist();
      if(!target.done)return pending(c.id,'飞书正在处理删除，专题日报已停止。请稍后点击“继续核对”。');
    }
    const verified=await this.read(c);
    if(targets.some(target=>verified.items.some(t=>target.type==='folder'?t.topicFolderToken===target.token:t.publication?.url===target.url)))
      return pending(c.id,'正在等待飞书目录确认删除，请稍后继续核对。');
  }
  async commit(id,data){
    const c=this.context(id,data.scope),s=this.service;
    let operation=s.store.setting(c.key);
    if(!c.openApi&&operation?.status!=='deleted'&&
       (operation?.trashProtocol!==undefined||operation?.targets?.some(t=>t.trashProtocol!==undefined)))
      throw new ServiceError(428,'请恢复原飞书应用和账号的授权后重试');
    this.idle(c);await this.authorize(c);
    if(operation?.status==='deleted')return {status:'deleted',topicId:id};
    if(!operation){
      operation=await this.preview(id,c.scope);
      if(operation.confirmation!==data.confirmation)throw new ServiceError(409,'专题内容已变化，请重新核对删除范围后确认');
      this.idle(c,operation.targets);
      operation={...operation,status:'pending',targets:operation.targets.map(t=>({...t,done:false})),createdAt:new Date().toISOString()};
    }else if(operation.confirmation!==data.confirmation)throw new ServiceError(409,'删除确认已变化，请重新打开确认窗口');
    if(c.openApi){
      const drive=this.storage(c).drive;
      if(operation.targets.length&&(typeof drive?.trash!=='function'||typeof drive?.trashStatus!=='function'))
        throw new ServiceError(503,'飞书删除服务暂不可用，请稍后继续核对');
      for(const target of operation.targets)this.checkChain(c,target);
    }
    // Persist intent before yielding: new research, schedule edits and lock
    // acquisition must stop while this topic's deletion is pending.
    const persist=()=>{s.store.saveSetting(c.key,operation);for(const target of operation.targets)s.store.saveSetting(topicDeletionResourceKey(c.scope,target.type==='folder'?target.token:target.url),c.key);};
    persist();this.busy.set(c.key,{id:'topic-deletion-'+id,title:'删除专题 · '+operation.question,kind:'topic',reason:'uploading',canOpenSession:false});
    try{
      try{await s.topicSchedules.removeTopic(id,c.scope);}catch(error){if(!operation.scheduleStopped){s.store.deleteSetting(c.key);for(const target of operation.targets)s.store.deleteSetting(topicDeletionResourceKey(c.scope,target.type==='folder'?target.token:target.url));}throw error;}
      operation.scheduleStopped=true;persist();this.assertCurrent(c);this.idle(c,operation.targets);
      const result=c.openApi
        ?await this.confirmOpenApi(c,operation.targets,persist)
        :await this.confirmLegacy(c,operation.targets,persist);
      if(result)return result;
      this.assertCurrent(c);operation.status='deleted';operation.deletedAt=new Date().toISOString();
      s.store.transaction(()=>{persist();for(const target of operation.targets)if(target.type==='folder')forgetTopicDirectory(s.store,target.parent,target.name,target.token);});
      s.store.runtimeLog('topic.deleted',{phase:'cloud_write',status:'completed'});
      return {status:'deleted',topicId:id};
    }finally{this.busy.delete(c.key);}
  }
  blockers(){return [...this.busy.values()];}
  async close(){await this.chain;}
}
