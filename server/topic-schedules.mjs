import { createHash } from 'node:crypto';
import { dailyRoster, dailyState } from './topic-daily-state.mjs';
import { inspectDaily, rememberDaily } from './topic-daily-check.mjs';
import { isDailyForDate } from './daily-date.mjs';
import { saveHostSchedule, removeHostSchedule, scheduleFailure } from './host-schedule.mjs';
import { z } from 'zod';
import { ServiceError } from './service-error.mjs';
import { topicCards, topicInput, topicTask, topicScope, assertTopicAvailable, topicScheduleDate, topicScheduleRequestKey, topicStoragePlacement, topicDocumentKey, topicDailyDocumentKey, TOPIC_FOLDER, LEGACY_TOPIC_FOLDER } from './topics.mjs';
import { previousScheduleRun, scheduleTiming } from './briefings.mjs';
import { topicMinuteWindow, topicRangeError, topicTimePattern, wholeDayTopicRange } from './topic-window.mjs';
import { cloudPublications } from './cloud-publications.mjs';
import { matchReboundTopics, rebindCandidates, topicScheduleReference } from './topic-schedule-rebind.mjs';
const DEFAULT_TOPIC_DAILY_TIME = '10:00';
const catchUpInterval = 60_000;
const hostTriggerGrace = 120_000;
// Resume paused conflicts after plan edits. Transient retries keep the original input.
const revision = plan => createHash('sha256').update(JSON.stringify([plan.activatedAt, plan.time, plan.range, plan.lookbackDays, plan.research, plan.storage])).digest('hex');
const sameRevision = (failure, plan) => !failure?.revision || failure.revision===revision(plan);
const permanent = new Set(['duplicate_folder','period_conflict','folder_mismatch','deleted','duplicate_report','prior_binding']);
const failureRetryDelay = 5 * 60_000;
const failureSetting = scope => 'topic-daily-dispatch:' + scope;
const pendingError = '未确认启动日报，请重试本期。';
const dispatchError = error => error instanceof ServiceError && error.status < 500
  ? error.message : '未能启动专题日报，请稍后重试。';
const autoDailyKey = task => 'topic-auto-daily:' + task.id;
const timeInput = z.string().regex(topicTimePattern, '时间格式应为 HH:mm');
const daysAgoInput = z.number().int().nonnegative();
const rangeInput = z.object({
  startDaysAgo: daysAgoInput, startTime: timeInput, endDaysAgo: daysAgoInput, endTime: timeInput,
}).strict();
export const topicScheduleInput=z.object({
  time:timeInput,
  lookbackDays:z.number().int().positive().default(1),
  range:rangeInput.optional(),
  enabled:z.boolean().default(true),
  research:topicInput.omit({prompt:true}),
}).strict().superRefine((plan, ctx) => {
  const message = topicRangeError(plan.range ?? wholeDayTopicRange(plan.lookbackDays), plan.time);
  if (message) ctx.addIssue({ code: 'custom', path: ['range'], message });
});
export class TopicSchedules {
  constructor(service,host,{publicationRun}={}){this.service=service;this.host=host;this.publicationRun=publicationRun;this.chain=Promise.resolve();}
  get schedule(){
    try { return (typeof this.host?.get==='function' ? this.host.get('schedule') : undefined) ?? this.host?.schedule; }
    catch (error) {
      if (!['ERR_NOT_READY','registry/not-ready','workspace/not-ready'].includes(error?.code)) throw error;
    }
  }
  async #discover(scope,enabled,info) {
    let schedule=this.schedule, endpoint=this.service.briefingSchedules?.endpointFile;
    // Retry only discovery. A failed host write can already have created a record.
    for (const delay of [150,450,900]) {
      if (!enabled || (schedule && endpoint)) break;
      info.readinessGap ??= schedule ? 'endpoint' : endpoint ? 'schedule' : 'both';
      info.readinessChecks=(info.readinessChecks ?? 0)+1;
      await new Promise(resolve=>setTimeout(resolve,delay));
      this.#assertScope(scope);
      if (this.service.closed) throw new ServiceError(503,'工作台正在停止，请稍后重试');
      schedule=this.schedule;
      endpoint=this.service.briefingSchedules?.endpointFile;
    }
    info.scheduleReady=!!schedule;
    info.endpointReady=!!endpoint;
    return {schedule,endpoint};
  }
  async forEditor(id) {
    const scope=this.scope();
    if (!this.schedule) await this.#discover(scope,true,{});
    this.#assertScope(scope);
    return this.get(id);
  }
  scope(){return topicScope(this.service.feishuSettings(),this.service.binding?.applicationSnapshot?.());}
  all(){return this.service.store.setting('topic-schedules')??{};}
  get(id){
    const {periodEdit:_edit,bindingIdentity: _identity, topicReference: _reference, legacyTrigger: _trigger, retiredByRebind: _retired, ...p} =
      this.all()[this.scope()+':'+id]??{topicId:id,time:DEFAULT_TOPIC_DAILY_TIME,enabled:false};
    const storage=p.research?(topicStoragePlacement(this.service,id)??p.storage??{rootName:LEGACY_TOPIC_FOLDER,flat:false}):undefined;
    const {prompt: _legacyPrompt, ...research} = p.research ?? {};
    return {...p,storage,lookbackDays:p.lookbackDays??1,range:p.range??wholeDayTopicRange(p.lookbackDays),
      ...(p.research ? {research} : {}),
      ...(p.enabled?scheduleTiming({...p,kind:'daily'}):{nextRunAt:null}),available:Boolean(this.schedule)};
  }
  #enqueue(change){
    const job=this.chain.then(change);
    this.chain=job.catch(()=>{});
    return job;
  }
  // Serialize topic identity matching and request creation separately from plan
  // mutations. Replayed/concurrent POSTs must see the first committed task.
  #submissionChain = Promise.resolve();
  submitTopic(submit) {
    const job = this.#submissionChain.then(submit);
    this.#submissionChain = job.catch(() => {});
    return job;
  }
  unconfirmedAutoDaily() { return {status:'unconfirmed',time:DEFAULT_TOPIC_DAILY_TIME}; }
  #initializing = new Set();
  #deferred() { return this.service.store.setting('topic-plan-awaiting-root') ?? {}; }
  #forget(id) {
    const pending=this.#deferred();
    if (!pending[id]) return;
    delete pending[id];
    this.service.store.saveSetting('topic-plan-awaiting-root',pending);
  }
  planTask(id) {
    const ref=this.service.store.setting('topic-plan-origin:'+id);
    return ref ? {id:ref.taskId} : undefined;
  }
  initializeInBackground(task,input,scope,bound) {
    const key=autoDailyKey(task);
    if (this.#initializing.has(key) || this.service.store.setting(key)) return this.autoDailyResult(task);
    this.service.store.saveSetting(key,this.unconfirmedAutoDaily());
    this.#initializing.add(key);
    void this.initializeDaily(task,input,scope,bound,true)
      .catch(()=>this.service.store.runtimeLog('topic.schedule.auto_enable.failed',{taskId:task.id},'warn'))
      .finally(()=>this.#initializing.delete(key));
    return this.autoDailyResult(task);
  }
  autoDailyResult(task) {
    if (this.#initializing.has(autoDailyKey(task))) return {status:'pending',time:DEFAULT_TOPIC_DAILY_TIME};
    const outcome = this.service.store.setting(autoDailyKey(task));
    if (outcome?.status==='waiting_root' && !this.#deferred()[task.topic.topicId]) return this.unconfirmedAutoDaily();
    if (outcome?.status === 'unconfirmed' && this.all()[topicScope(task.feishuRoot,task.feishuApp)+':'+task.topic.topicId]?.enabled) return undefined;
    if (outcome?.status === 'enabled') {
      const scope = topicScope(task.feishuRoot, task.feishuApp);
      const plan = this.all()[scope+':'+task.topic.topicId];
      if (scope !== this.scope() || !plan?.enabled || plan.time !== outcome.time) return undefined;
    }
    return outcome ?? undefined;
  }
  initializeDaily(task,input,verifiedScope,expectedBinding,claimed=false) {
    return this.#enqueue(async()=>{
      const key=autoDailyKey(task), id=task.topic.topicId, store=this.service.store;
      if (!claimed && store.setting(key)) return this.autoDailyResult(task);
      store.saveSetting('topic-plan-origin:'+id,{taskId:task.id});
      const scope=topicScope(task.feishuRoot,task.feishuApp);
      const info={task,phase:'initial',hostCalled:false,rootReady:!!task.feishuRoot.folderToken};
      const finish=store.telemetry?.action?.('topic_plan');
      if(this.all()[scope+':'+id]) { finish?.(200,{...info,plan:'existing'});return; }
      const uncertain=store.saveSetting(key,this.unconfirmedAutoDaily());
      if (!info.rootReady && expectedBinding?.openId && scope===this.scope()) {
        // Only this branch proves that no call to the scheduler has been made.
        // Store the intent separately from the public task and never infer it from old failures.
        const state=store.saveSetting(key,{status:'waiting_root',time:DEFAULT_TOPIC_DAILY_TIME});
        store.saveSetting('topic-plan-awaiting-root',{...this.#deferred(),[id]:{
          taskId:task.id,scope,openId:expectedBinding.openId,appId:expectedBinding.appId,at:Date.now()
        }});
        finish?.(202,{...info,plan:'waiting_root',reason:'root_pending'});
        this.reportReady(store.get(task.id));
        return state;
      }
      if (!info.rootReady || verifiedScope!==scope || scope!==this.scope()) {
        finish?.(409,{...info,plan:'unconfirmed',reason:scope!==this.scope()?'scope_changed':'unverified'});
        return uncertain;
      }
      return this.#activate(task,input,scope,expectedBinding,info,finish);
    });
  }
  async #activate(task,{question,sources,requirements},scope,expectedBinding,info,finish) {
    const store=this.service.store, key=autoDailyKey(task);
    // Claim before any asynchronous work. An interrupted host call must never be replayed.
    const uncertain=store.saveSetting(key,this.unconfirmedAutoDaily());
    try {
      info.reason='precheck';
      const plan=await this.commit(task.topic.topicId,{time:DEFAULT_TOPIC_DAILY_TIME,research:{question,sources,requirements}},
        scope,{newOnly:true,expectedBinding,reportLanguage:task.reportLanguage,info});
      if (plan.enabled) {
        const saved=store.saveSetting(key,{status:'enabled',time:plan.time});
        finish?.(200,{...info,reason:'confirmed',plan:'enabled',enabled:true});
        return saved;
      }
    } catch(error) {
      store.runtimeLog('topic.schedule.auto_enable.failed',{taskId:task.id,code:error.code??'TOPIC_SCHEDULE_FAILED'},'warn');
      finish?.(error.status??503,{...info,plan:'unconfirmed',error});
      return uncertain;
    }
    finish?.(409,{...info,plan:'unconfirmed'});
    return uncertain;
  }
  reportReady(task) {
    if (!task?.topic || task.topic.window || task.status!=='ready' || task.publication?.status!=='published') return;
    const id=task.topic.topicId;
    if(this.#deferred()[id]?.taskId!==task.id) return;
    return this.#enqueue(async()=>{
      const pending=this.#deferred()[id], service=this.service, store=service.store;
      if(!pending || pending.taskId!==task.id || service.closed || service.offline?.() || service.binding?.completing || service.binding?.configuring) return;
      const current=store.get(task.id);
      if(current?.status!=='ready' || current.publication?.status!=='published') return;
      const root=current.feishuRoot, scope=topicScope(root,current.feishuApp);
      const info={phase:'after_root',task:current,rootReady:!!root.folderToken,hostCalled:false,waitMs:Date.now()-pending.at};
      const finish=store.telemetry?.action?.('topic_plan');
      const key=autoDailyKey(current);
      const skip=reason=>{
        this.#forget(id);
        store.saveSetting(key,this.unconfirmedAutoDaily());
        finish?.(409,{...info,reason,plan:'skipped'});
      };
      if(!root.folderToken || !current.publication.url || current.publication.target!=='feishu' ||
          store.setting(topicDocumentKey(current))?.url!==current.publication.url) return skip('unverified');
      if(scope!==this.scope() || pending.scope!==topicScope({...root,folderToken:undefined},current.feishuApp))
        return skip('scope_changed');
      if(Object.values(this.all()).some(p=>p.topicId===id)) return skip('existing');
      try { service.assertStorageLocation?.(current); } catch { return skip('scope_changed'); }
      try { assertTopicAvailable(service,current.topic); } catch { return skip('deleted'); }
      // Manual saves, disabling and deletion use the same queue. Consume the
      // intent first so restart, repeated publication events and ticks cannot double-create.
      this.#forget(id);
      await this.#activate(current,current.topic,scope,pending,info,finish);
    }).catch(()=>this.service.store.runtimeLog('topic.schedule.auto_enable.failed',{taskId:task.id},'warn'));
  }
  async recoverPendingPlans() {
    for(const [id,ref] of Object.entries(this.#deferred())) {
      const task=this.service.store.get(ref.taskId);
      if(!task) {
        this.#forget(id);
        this.service.store.deleteSetting(autoDailyKey({id:ref.taskId}));
        this.service.store.telemetry?.action?.('topic_plan')?.(200,{task:{id:ref.taskId},phase:'after_root',
          plan:'skipped',reason:'deleted',hostCalled:false});
      }
      else await this.reportReady(task);
    }
  }
  save(id,input,reportLanguage,info={}) {
    const scope=this.scope();
    return this.#enqueue(()=>{
      this.#assertScope(scope);
      topicScheduleInput.parse(input);
      this.#cancelPending(id);
      return this.commit(id,input,scope,{reportLanguage,info});
    });
  }
  cancelPendingReport(task) {
    const id=task.topic.topicId;
    return this.#enqueue(()=>{
      if (this.#deferred()[id]?.taskId===task.id) this.#cancelPending(id,'cancelled');
    });
  }
  #cancelPending(id,reason='manual') {
    const ref=this.#deferred()[id];
    if(!ref) return;
    this.#forget(id);
    this.service.store.deleteSetting(autoDailyKey({id:ref.taskId}));
    this.service.store.telemetry?.action?.('topic_plan')?.(200,{task:{id:ref.taskId},phase:'after_root',plan:'skipped',reason,hostCalled:false});
  }
  async commit(id,input,scope,{newOnly=false,expectedBinding,reportLanguage,info={}}={}){
    z.string().uuid().parse(id);const v=topicScheduleInput.parse(input);
    const placement=topicStoragePlacement(this.service,id)??this.get(id).storage;
    const documentTask={topic:{topicId:id},feishuRoot:this.service.feishuSettings(),feishuApp:this.service.binding?.applicationSnapshot?.()};
    if(!placement&&this.service.store.setting(topicDocumentKey(documentTask))?.url)
      throw Object.assign(new Error('请刷新专题列表以核对原目录'),{status:409});
    const storage=placement??{rootName:TOPIC_FOLDER,flat:false};
    topicMinuteWindow(new Date(), v.range ?? wholeDayTopicRange(v.lookbackDays));
    assertTopicAvailable(this.service,{topicId:id});
    if(scope!==this.scope())throw Object.assign(new Error('飞书目录或账号已变化，请重新设置'),{status:409});
    info.reason='host_unavailable';
    const {schedule,endpoint}=await this.#discover(scope,v.enabled,info);
    this.#assertScope(scope);
    if (!schedule) throw new ServiceError(503,'当前宿主未启用官方 Schedule 服务');
    if (v.enabled && !endpoint) throw new ServiceError(503,'工作台定时任务服务尚未就绪，请稍后重试');
    info.reason='authorization';
    const bound=v.enabled?await this.service.binding.requireBound(undefined,
      info.phase==='after_root'?{allowDeferred:false,background:true}:undefined):null;
    if (info.phase==='after_root' && bound?.verifyDeferred)
      throw Object.assign(new Error('未能在线核对飞书账号，请手动设置主题日报'),{status:428});
    if(scope!==this.scope()||expectedBinding&&['openId','appId'].some(field=>expectedBinding[field]&&expectedBinding[field]!==bound?.[field]))
      throw Object.assign(new Error('飞书目录或账号已变化，请重新设置'),{status:409});
    info.reason='session';
    const key=scope+':'+id,old=this.all()[key]??{};
    let sessionId=old.sessionId;
    info.hadRecord=!!old.record?.id;
    if (v.enabled) {
      try {
        const sessions=this.service.nativeSessions;
        info.sessionStep='preflight';
        if (!sessions?.bindSession || (!sessionId && (!sessions.createHostSession ||
            !this.host?.sessionController?.resolveAgent || !this.host?.permissionPresets?.set)))
          throw new ServiceError(503,'宿主会话服务尚未就绪，请稍后重新设置主题日报');
        if (!sessionId) {
          info.sessionStep='create';
          sessionId=(await sessions.createHostSession())?.sessionId;
          if (!sessionId) throw new ServiceError(503,'宿主没有返回会话，请检查工作台后重试');
          info.sessionStep='resolve';
          const resolved=await this.host.sessionController.resolveAgent(sessionId);
          if (!resolved?.agent?.session) throw new ServiceError(503,'宿主会话未就绪，尚未设置主题日报');
          info.sessionStep='preset';
          await this.host.permissionPresets.set(resolved.agent.session,'danger-full-access');
        }
        info.sessionStep='bind';
        await sessions.bindSession(sessionId);
        info.sessionStep='ready';
      } catch (error) {
        info.hostError=error;
        if (error instanceof ServiceError) throw error;
        throw new ServiceError(503,'未能连接主题日报会话，请检查宿主工作区后重试。原定时配置已保留');
      }
      // Authorization and host setup can yield while the active location changes.
      if (scope!==this.scope()) {
        info.reason='scope_changed';
        this.#assertScope(scope);
      }
    }
    assertTopicAvailable(this.service,{topicId:id});

    const plan={...v,topicId:id,scope,sessionId,storage,enabled:false};
    if ((old.topicId ? old.reportLanguage : reportLanguage) === 'en') plan.reportLanguage = 'en';
    if (bound?.appId && bound.openId && !bound.verifyDeferred && documentTask.feishuRoot.folderToken) {
      plan.bindingIdentity = { appId: bound.appId, openId: bound.openId, rootToken: documentTask.feishuRoot.folderToken };
      plan.topicReference = topicScheduleReference(this.service.store, documentTask);
    }
    if (v.enabled && old.legacyTrigger) plan.legacyTrigger = old.legacyTrigger;
    const persist=()=>this.service.store.saveSetting('topic-schedules',{...this.all(),[key]:plan});
    if(v.enabled){
      const prompt=`使用 Node.js 读取 ${JSON.stringify(endpoint)} 的 url，向该 url 加 /api/topics/trigger/${id} 发起 POST，Content-Type application/json，body ${JSON.stringify({scope})}。若提醒中含 occurrence_at，将该时间原样加为 body 的 scheduledFor。请求超时设为 30 秒，只发送一次。无论成功、超时或返回错误，简述结果并立即结束本轮。不要自行调研，不要修复环境、重复请求或询问用户。`;
      if (newOnly) {
        this.#assertScope(scope);
        if (this.service.closed) throw new ServiceError(503,'工作台正在停止，请稍后重试');
        if (info.phase==='after_root') this.service.assertStorageLocation?.(info.task);
      }
      try {
        info.reason='host_save';
        info.hostOperation=old.record?.id ? (typeof schedule.edit==='function'?'update':'replace') : 'create';
        info.hostCalled=true;
        plan.record=await saveHostSchedule(schedule,sessionId,{title:(plan.reportLanguage==='en'?'Daily topic report · ':'专题日报 · ')+v.research.question,prompt,daily:{time:v.time+':00',time_zone:'Asia/Shanghai'}},old.record);
        info.hostConfirmed=true;
        if (newOnly && scope !== this.scope()) {
          info.reason='scope_changed';
          // The old-scope callback cannot trigger a report. Remove its host
          // record if possible rather than activating it under a new scope.
          await removeHostSchedule(schedule,sessionId,plan.record.id).catch(() => {});
          throw Object.assign(new Error('保存日报期间飞书目录或账号已变化'),{status:409});
        }
      } catch(error) {
        info.hostError=error;
        const preserved=Object.keys(old).length ? {...old,sessionId} : {...v,topicId:id,scope,sessionId,storage,enabled:false};
        this.service.store.saveSetting('topic-schedules',{...this.all(),[key]:preserved});
        this.service.store.runtimeLog('topic.schedule.failed',{phase:'schedule_save',
          code:typeof error?.code==='string'?error.code:'SCHEDULE_SAVE_FAILED'},'error');
        throw scheduleFailure(error);
      }
    }
    if (!v.enabled && old.record) {
      info.reason='host_remove'; info.hostOperation='delete'; info.hostCalled=true;
      try { await removeHostSchedule(schedule,sessionId,old.record.id); info.hostConfirmed=true; }
      catch(error) { info.hostError=error; throw scheduleFailure(error); }
    }
    plan.enabled=v.enabled;
    plan.activatedAt=old.enabled&&old.time===v.time?old.activatedAt:new Date().toISOString();
    const now=new Date(this.service.topicDigest?.now?.() ?? Date.now());
    const day=topicScheduleDate(now);
    const previous=old.range ?? wholeDayTopicRange(old.lookbackDays);
    const next=v.range ?? wholeDayTopicRange(v.lookbackDays);
    // Keep the original period across repeated edits on the same delivery day.
    const range=old.periodEdit?.day===day ? old.periodEdit.range : previous;
    if (old.topicId && Object.keys(next).some(k=>range[k]!==next[k])) {
      plan.periodEdit={day,range};
      info.periodChanged=true;
    }
    info.reason='persist';
    persist();
    info.reason='confirmed';
    return {...this.get(id),...(plan.enabled && plan.periodEdit && {periodChanged:true})};
  }
  #dispatching = new Map();
  #failures(scope) { return this.service.store.setting(failureSetting(scope)) ?? {}; }
  #changeFailure(scope, key, failure) {
    const saved = this.#failures(scope);
    if (failure) saved[key] = failure;
    else if (saved[key]) delete saved[key];
    else return;
    this.service.store.saveSetting(failureSetting(scope), saved);
  }
  #input(plan, scheduledFor) {
    return topicTask({...plan.research,topicId:plan.topicId},scheduledFor,plan.range,plan.storage);
  }
  #missing(key, failure) {
    const {topicId} = failure.input.topic, scope = this.scope();
    const date = topicScheduleDate(new Date(failure.scheduledFor));
    const state = dailyState(this.service,scope,topicId,date,this.all()[scope+':'+topicId]);
    return state.key === key && !state.request && !state.source && !state.deleted && !this.#dispatching.has(key) &&
      (!this.service.store.setting(topicDailyDocumentKey({...failure.input,feishuRoot:state.root,feishuApp:state.app}))?.url || Boolean(failure.failedAt));
  }
  failures(scope = this.scope(), now = Date.now()) {
    if (scope !== this.scope()) return [];
    const plans = this.all();
    const candidates = {...this.#failures(scope)};
    // Before dispatch failures were persisted, the digest recorded the topics
    // whose callbacks reached the workbench. Recover those known missed dates.
    for (const [date, day] of Object.entries(this.service.topicDigest?.days?.(scope) ?? {})) {
      for (const id of day.triggered ?? []) {
        const plan = plans[scope+':'+id];
        if (!plan?.enabled) continue;
        const scheduledFor = Date.parse(date + 'T' + plan.time + ':00+08:00');
        if (!Number.isFinite(scheduledFor) || scheduledFor + hostTriggerGrace > now ||
          Date.parse(plan.activatedAt) > Math.min(now, Date.parse(date+'T23:59:59.999+08:00'))) continue;
        const {key} = dailyState(this.service,scope,id,date,plan);
        if (!candidates[key] && !this.service.store.request(key)) {
          candidates[key] = {scheduledFor, input:this.#input(this.get(id),scheduledFor), error:pendingError};
        }
      }
    }
    return Object.entries(candidates).filter(([key, failure]) =>
      plans[scope+':'+failure.input.topic.topicId]?.enabled && this.#missing(key,failure))
      .map(([, {scheduledFor,input,error,paused}]) => ({
        topicId:input.topic.topicId, title:input.topic.question, scheduledFor:new Date(scheduledFor).toISOString(),
        date:topicScheduleDate(new Date(scheduledFor)), window:input.topic.window.display, error:paused ? error+'（本期已暂停自动重试，核对后可手动重试）' : error,
      })).sort((a,b) => b.scheduledFor.localeCompare(a.scheduledFor));
  }
  async retryFailure(scope, id, date) {
    this.#assertScope(scope);
    const failure = this.failures(scope).find(item => item.topicId === id && item.date === date);
    if (!failure) return null;
    return this.trigger(id,{scope,scheduledFor:Date.parse(failure.scheduledFor),manualRetry:true});
  }
  missingToday(cards, scope = this.scope(), now = this.service.topicDigest?.now?.() ?? Date.now()) {
    if (scope !== this.scope()) return [];
    const date = topicScheduleDate(new Date(now));
    const plans = this.all();
    const failures = this.#failures(scope);
    const missing = [];
    for (const card of cards) {
      const id = card.topic.topicId;
      const plan = plans[scope+':'+id];
      if (card.deletion || !plan?.enabled || Date.parse(plan.activatedAt) > now) continue;
      const scheduledFor = Date.parse(date + 'T' + plan.time + ':00+08:00');
      if (!Number.isFinite(scheduledFor) || scheduledFor > now) continue;
      const input = this.#input({...plan, range:plan.range??wholeDayTopicRange(plan.lookbackDays)},scheduledFor);
      if (card.dailyReports.some(report => isDailyForDate(report, date))) continue;
      const {key} = dailyState(this.service,scope,id,date,plan);
      if (!failures[key] && !this.#previousRequest(plan,date) && this.#missing(key,{input,scheduledFor})) {
        missing.push({topicId:id, title:card.topic.question, scheduledFor, date});
      }
    }
    return missing;
  }
  async retryMissingToday(scope, candidate) {
    this.#assertScope(scope);
    const {topicId, scheduledFor, date} = candidate;
    const now = this.service.topicDigest?.now?.() ?? Date.now();
    const plan = this.get(topicId);
    if (!plan.enabled || date !== topicScheduleDate(new Date(now)) || scheduledFor > now ||
        scheduledFor !== Date.parse(date + 'T' + plan.time + ':00+08:00')) return null;
    const input = this.#input(plan,scheduledFor);
    const {key} = dailyState(this.service,scope,topicId,date,plan);
    if (this.#previousRequest(this.all()[scope+':'+topicId],date) || !this.#missing(key,{input,scheduledFor})) return null;
    return this.trigger(topicId,{scope,scheduledFor,manualRetry:true});
  }
  async trigger(id, {scope=this.scope(), scheduledFor, manualRetry=false} = {}, dayChanged) {
    const activeScope = this.scope();
    const plans = this.all();
    if (scope !== activeScope) {
      const migrated = Object.values(plans).find(plan => plan.scope === activeScope && plan.enabled &&
        plan.legacyTrigger?.scope === scope && plan.legacyTrigger.topicId === id);
      if (!migrated) throw new ServiceError(409, '专题日报绑定的账号或目录已切换');
      // The original host schedule still sends its original topic ID and scope.
      scheduledFor ??= previousScheduleRun({ ...migrated, kind: 'daily' });
      scope = activeScope;
      id = migrated.topicId;
    }
    if (this.service.closed) throw new ServiceError(503, '工作台正在停止，请稍后重试');
    assertTopicAvailable(this.service,{topicId:id});
    const plan = this.get(id);
    if (!plan.enabled) throw new ServiceError(409, '专题日报未启用');
    scheduledFor = new Date(scheduledFor ?? Date.now()).getTime();
    const saved = plans[scope+':'+id];
    if (!manualRetry && saved?.legacyTrigger && scheduledFor < Date.parse(saved.activatedAt)) {
      throw new ServiceError(409, '该定时时段早于日报计划恢复时间');
    }
    const date = new Date(scheduledFor), day = topicScheduleDate(date);
    const state = dailyState(this.service,scope,id,day,saved);
    const {key} = state;
    if (!state.deleted) this.service.store.telemetry?.due?.('topic_daily',key,scheduledFor,saved.activatedAt,state.request?.task_id,!!state.source);
    if (state.source && !state.request) return state.source;
    const now = this.service.topicDigest?.now?.() ?? Date.now();
    const dispatch=reason=>this.service.store.telemetry?.dispatch?.(key,reason);
    if (state.folderToken && !dailyRoster(this.service,scope,day,{},Math.max(now,scheduledFor),plans).includes(id)) {
      dispatch('conflict');
      throw new ServiceError(409,'该目录已由另一专题计划负责，请核对当前计划');
    }
    if (state.request) return this.service.require(state.request.task_id);
    const previous = this.#previousRequest(saved,day);
    if (previous && !this.service.topicDigest?.documents) {
      dispatch('prior_binding');
      return this.service.require(previous.task_id);
    }
    const pending = this.#dispatching.get(key);
    if (pending) return pending;

    const priorFailure = this.#failures(scope)[key];
    const failure = !priorFailure?.paused || sameRevision(priorFailure,saved) ? priorFailure : undefined;
    scheduledFor = failure?.scheduledFor ?? scheduledFor;
    const input = failure?.input ?? this.#input(plan,scheduledFor);
    this.service.topicDigest?.expect(scope,day,id);
    dispatch('attempt');
    const job = this.#dispatch(scope,state,scheduledFor,input,saved,day,dayChanged).then(task=>{
      dispatch(this.service.store.request(key)?'started':'reused');
      return task;
    }).catch(error=>{
      dispatch(error.dispatchReason==='backoff'?'backoff':error.dispatchReason==='prior_binding'?'prior_binding':error.status===428?'authorization':error.status===409?'conflict':'failed');
      throw error;
    }).finally(() => this.#dispatching.delete(key));
    this.#dispatching.set(key,job);
    return job;
  }
  #previousRequest(plan, day) {
    const previous = plan?.legacyTrigger;
    return previous && this.service.store.request(topicScheduleRequestKey(previous.scope, previous.topicId, day));
  }
  async #dispatch(scope, state, scheduledFor, input, plan, day, dayChanged) {
    const {key} = state;
    const current = () => {
      if (this.service.closed || scope !== this.scope() || dayChanged?.()) return false;
      const live = this.all()[scope+':'+plan.topicId];
      if (!live?.enabled || JSON.stringify(live) !== JSON.stringify(plan)) return false;
      const next = dailyState(this.service,scope,plan.topicId,day,live);
      return !next.deleted && next.key === key && next.folderToken === state.folderToken &&
        next.folder?.dailyFolderToken === state.folder?.dailyFolderToken;
    };
    try {
      if (this.service.cloudOnly) {
        const checked = await inspectDaily(this.service,plan,input,state,this.publicationRun,scheduledFor);
        if (!current()) throw new ServiceError(409,'专题计划或目录已变化，稍后重新核对');
        if (checked) {
          const store = this.service.store;
          const save = () => rememberDaily(store,state,input,checked,scheduledFor);
          if (store.transaction) store.transaction(save);
          else save();
          state.folder = checked.target;
          state.folderToken = checked.target.folderToken;
          if (checked.receipt) {
            const {source} = dailyState(this.service,scope,plan.topicId,day,plan);
            if (!source) throw new ServiceError(409,'已有日报的状态已变化，请重新核对');
            this.#changeFailure(scope,key,null);
            this.service.store.telemetry?.due?.('topic_daily',key,scheduledFor,plan.activatedAt,undefined,true);
            if (checked.previousWindow) store.telemetry?.periodRetained?.();
            return source;
          }
        }
      }
      // A rebound plan may reuse an actual document in the current folder,
      // but an existing submission in the old binding must not run twice.
      if (this.#previousRequest(plan,day)) throw Object.assign(new ServiceError(409,'原绑定已提交本期日报，请核对当前目录'),{dispatchReason:'prior_binding'});
      const task = await this.service.createAuthorized(input,key,{
        reportLanguage:plan.reportLanguage,
        scheduled:{kind:'topic',scheduledFor:new Date(scheduledFor).toISOString()},topicScheduleScope:scope,verifyPlan:current,
      });
      this.#changeFailure(scope,key,null);
      return task;
    } catch (error) {
      if (error.dispatchReason!=='backoff' && current() && !this.service.store.request(key)) {
        const old = this.#failures(scope)[key];
        const reason = error.dispatchReason ?? (error.status===409 ? 'conflict' : error.status===428 ? 'authorization' : 'transient');
        const consecutive = sameRevision(old,plan) && old?.reason===reason ? (old.consecutive ?? 0)+1 : 1;
        const paused = error.status===409 && (permanent.has(reason) || consecutive>=3);
        this.#changeFailure(scope,key,{scheduledFor,input,error:dispatchError(error),failedAt:Date.now(),
          authorization:error.status===428,revision:revision(plan),reason,consecutive,paused});
        this.service.store.runtimeLog('topic.daily.dispatch_failed',{
          code:error.code ?? 'TOPIC_SCHEDULE_FAILED',httpStatus:error.status,dispatchReason:reason,consecutive,paused,
          planChanged:Boolean(old && !sameRevision(old,plan)),
          existingReport:['period_conflict','duplicate_report','invalid_link','empty_document'].includes(reason) ? true : undefined,
        },'warn');
      }
      throw error;
    }
  }
  #assertScope(scope){
    if(scope!==this.scope())throw Object.assign(new Error('飞书目录或账号已变化，请重新核对专题'),{status:409});
  }
  async #disable(id,scope,{deleting=false,info={}}={}){
    this.#assertScope(scope);
    const key=scope+':'+id,old=this.all()[key];
    this.#cancelPending(id);
    if(!old||(!deleting&&!old.enabled))return;
    if(!deleting)assertTopicAvailable(this.service,{topicId:id});
    info.hadRecord=!!old.record?.id;
    if(old.record){
      info.reason='host_unavailable';
      const schedule=this.schedule;
      if(!schedule||!old.sessionId||!old.record.id)
        throw Object.assign(new Error('无法停止专题日报，请检查宿主自动化服务后重试'),{status:503});
      info.reason='host_remove'; info.hostOperation='delete'; info.hostCalled=true;
      try { await removeHostSchedule(schedule,old.sessionId,old.record.id); info.hostConfirmed=true; }
      catch(error) {
        info.hostError=error;
        throw Object.assign(new Error(deleting?'停止专题日报失败，尚未删除飞书文件，请重试':'关闭每日追踪失败，原有定时配置已保留，请重试'),{status:503});
      }
    }
    // Persist against the original scope even if it switched during host removal.
    // No research, document, session or task state is changed.
    info.reason='persist';
    const {record,...saved}=old;
    this.service.store.saveSetting('topic-schedules',{...this.all(),[key]:{...saved,enabled:false,nextRunAt:null}});
  }
  stop(id,scope,info={}){
    z.string().uuid().parse(id);
    return this.#enqueue(async()=>{
      await this.#disable(id,scope,{info});
      info.reason='scope_changed';
      this.#assertScope(scope);
      info.reason='confirmed';
      return this.get(id);
    });
  }
  removeTopic(id,scope){return this.#enqueue(()=>this.#disable(id,scope,{deleting:true}));}
  start() {
    void Promise.resolve(this.recoverMissed()).finally(() => this.service.topicDigest?.tick());
    if (!this.service.nativeSessions) return;
    this.catchUpTimer = setInterval(() => void this.recoverMissed(),catchUpInterval);
    this.catchUpTimer.unref?.();
  }
  async close() {
    clearInterval(this.catchUpTimer);
    await this.catchingUp;
    await this.chain;
    await Promise.allSettled(this.#dispatching.values());
  }
  recoverMissed() {
    const binding = this.service.binding;
    if (this.service.closed || binding?.completing || binding?.configuring) return;
    this.catchingUp ??= this.recoverPendingPlans().then(()=>this.catchUpMissed(undefined,hostTriggerGrace)).catch(() => {
      this.service.store.runtimeLog('topic.catchup.failed',{code:'TOPIC_SCHEDULE_FAILED'},'warn');
    }).then(() => this.reconcileBindings()).catch(() => {
      this.service.store.runtimeLog('topic.schedule.rebind_failed', { code: 'TOPIC_SCHEDULE_REBIND_FAILED' }, 'warn');
    }).finally(() => { this.catchingUp = null; });
    return this.catchingUp;
  }
  async catchUpMissed(at, graceMs = 0) {
    const offline = this.service.offline?.();
    const now = at ?? Date.now();
    const scope = this.scope(), failures = this.#failures(scope);
    const today = topicScheduleDate(new Date(now));
    const dayChanged = () => today !== topicScheduleDate(new Date(at ?? Date.now()));
    const plans = this.all();
    const enabled = Object.values(plans).filter(p => p.scope === scope && p.enabled && p.research);
    const eligible = new Set(dailyRoster(this.service,scope,today,{},now,enabled));
    for (const [key, failure] of Object.entries(failures)) {
      if (offline || !failure.authorization || failure.scheduledFor > now ||
          topicScheduleDate(new Date(failure.scheduledFor)) !== today || !this.#missing(key, failure)) continue;
      const id = failure.input.topic.topicId, plan = plans[scope+':'+id];
      if (!plan?.enabled || !eligible.has(id) || Date.parse(plan.activatedAt) > now) continue;
      if (this.service.closed || scope !== this.scope()) return;
      try { await this.service.binding.requireBound(this.service.binding.applicationSnapshot(), {allowDeferred:false,background:true}); }
      catch { return; }
      if (this.service.closed || scope !== this.scope() || dayChanged()) return;
      await this.trigger(id,{scope,scheduledFor:failure.scheduledFor,manualRetry:true},dayChanged).catch(() => {});
    }
    for (const plan of enabled) {
      if (this.service.closed || scope !== this.scope() || dayChanged()) return;
      if (!eligible.has(plan.topicId)) continue;
      const slot = Date.parse(today+'T'+plan.time+':00+08:00');
      const activated = Date.parse(plan.activatedAt);
      // A plan enabled after its slot has no pending host callback today.
      if (!Number.isFinite(slot) || slot > now || activated > now ||
          ((!plan.activatedAt || activated <= slot) && now-slot < graceMs)) continue;
      const state = dailyState(this.service,scope,plan.topicId,today,plan);
      const failure = sameRevision(failures[state.key],plan) ? failures[state.key] : undefined;
      if (!state.deleted) this.service.store.telemetry?.due?.('topic_daily',state.key,slot,plan.activatedAt,state.request?.task_id,!!state.source);
      if (state.deleted || state.request || state.source) continue;
      const dispatch=reason=>this.service.store.telemetry?.dispatch?.(state.key,reason);
      const wait=offline?'offline':this.service.researchWaiting?.()?'backoff':failure?.paused?'conflict':failure?.authorization?'authorization':
        now < (failure?.failedAt ?? 0) + failureRetryDelay?'backoff':undefined;
      if (wait) { dispatch(wait); continue; }
      await this.trigger(plan.topicId,{scope,scheduledFor:slot,manualRetry:true},dayChanged).catch(()=>{});
    }
  }

  #lastRebindScan;
  async reconcileBindings() {
    const { service } = this;
    const binding = service.binding;
    const app = binding?.applicationSnapshot?.();
    const root = service.feishuSettings();
    const scope = this.scope();
    if (service.closed || !this.schedule || !service.nativeSessions || binding?.completing || binding?.configuring ||
        !root.folderToken || !app?.appId || !app.ownerOpenId) return;
    const plans = this.all();
    if (!Object.values(plans).some(plan => plan.enabled && plan.scope !== scope)) return;
    if (this.#lastRebindScan?.scope === scope && Date.now() - this.#lastRebindScan.at < failureRetryDelay) return;
    this.#lastRebindScan = { scope, at: Date.now() };
    if (!rebindCandidates(service.store, plans, root, app, scope).length) return;

    const owner = await binding.requireBound(app, { allowDeferred: false });
    if (owner.appId !== app.appId || owner.openId !== app.ownerOpenId || owner.verifyDeferred || scope !== this.scope() ||
        binding.completing || binding.configuring || service.closed) return;
    const remote = await cloudPublications(service, 'topic', { refresh: true, run: this.publicationRun });
    await this.#enqueue(async () => {
      if (scope !== this.scope() || binding.completing || binding.configuring || service.closed) return;
      const plans = this.all();
      const candidates = rebindCandidates(service.store, plans, root, app, scope);
      const matches = matchReboundTopics(candidates, topicCards(service, remote.items), remote.items);
      for (const { key, plan, card } of matches) {
        if (scope !== this.scope() || binding.completing || binding.configuring || service.closed) return;
        const topicId = card.topic.topicId;
        const destination = scope + ':' + topicId;
        const current = plans[destination];
        const { record, ...previous } = plan;
        if (current && !current.retiredByRebind) {
          // A newer enabled or explicitly disabled plan is the user's choice.
          // Retire its redundant predecessor without creating another schedule.
          try {
            if (!Object.values(plans).some(item => item.scope === scope && item.enabled && item.record?.id === record.id)) {
              await removeHostSchedule(this.schedule, plan.sessionId, record.id);
            }
          } catch {
            service.store.runtimeLog('topic.schedule.rebind_failed', { code: 'TOPIC_SCHEDULE_RETIRE_FAILED' }, 'warn');
            continue;
          }
        } else {
          plans[destination] = {
            ...plan, scope, topicId, activatedAt: new Date().toISOString(),
            storage: topicStoragePlacement(service, topicId) ?? plan.storage,
            bindingIdentity: { appId: owner.appId, openId: owner.openId, rootToken: root.folderToken },
            topicReference: topicScheduleReference(service.store, { topic: { topicId }, feishuRoot: root, feishuApp: app }),
            legacyTrigger: plan.legacyTrigger ?? { scope: plan.scope, topicId: plan.topicId },
          };
        }
        // Returning to an earlier binding can reuse this slot. Only a user
        // disabling the plan in that binding should prevent its restoration.
        plans[key] = { ...previous, enabled: false, nextRunAt: null, retiredByRebind: true };
        service.store.saveSetting('topic-schedules', plans);
        service.store.runtimeLog('topic.schedule.rebound', { status: 'completed' });
      }
    });
  }
}
