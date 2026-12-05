import { saveHostSchedule, removeHostSchedule, scheduleFailure } from './host-schedule.mjs';
import { z } from 'zod';
import { topicInput, topicTask, topicScope, assertTopicAvailable, topicScheduleDate, topicScheduleRequestKey, topicStoragePlacement, topicDocumentKey, TOPIC_FOLDER, LEGACY_TOPIC_FOLDER } from './topics.mjs';
import { withTopicTotalMerge } from './topic-defaults.mjs';
import { previousScheduleRun, scheduleTiming } from './briefings.mjs';
import { topicMinuteWindow, topicRangeError, topicTimePattern, wholeDayTopicRange } from './topic-window.mjs';
const timeInput = z.string().regex(topicTimePattern, '时间格式应为 HH:mm');
const daysAgoInput = z.number().int().nonnegative();
const rangeInput = z.object({
  startDaysAgo: daysAgoInput, startTime: timeInput, endDaysAgo: daysAgoInput, endTime: timeInput,
}).strict();
const catchUpInterval = 60_000;
const hostTriggerGrace = 120_000;
export const topicScheduleInput=z.object({
  time:timeInput,
  lookbackDays:z.number().int().positive().default(1),
  range:rangeInput.optional(),
  enabled:z.boolean().default(true),
  research:topicInput,
}).strict().superRefine((plan, ctx) => {
  const message = topicRangeError(plan.range ?? wholeDayTopicRange(plan.lookbackDays), plan.time);
  if (message) ctx.addIssue({ code: 'custom', path: ['range'], message });
});
export class TopicSchedules {
  constructor(service,host){this.service=service;this.host=host;this.chain=Promise.resolve();}
  get schedule(){return typeof this.host?.get==='function'?this.host.get('schedule'):this.host?.schedule;}
  scope(){return topicScope(this.service.feishuSettings(),this.service.binding?.applicationSnapshot?.());}
  all(){return this.service.store.setting('topic-schedules')??{};}
  get(id){
    const p=this.all()[this.scope()+':'+id]??{topicId:id,time:'09:00',enabled:false};
    const storage=p.research?(topicStoragePlacement(this.service,id)??p.storage??{rootName:LEGACY_TOPIC_FOLDER,flat:false}):undefined;
    return {...p,storage,lookbackDays:p.lookbackDays??1,range:p.range??wholeDayTopicRange(p.lookbackDays),
      ...(p.research?.prompt&&!storage?.flat?{research:{...p.research,prompt:withTopicTotalMerge(p.research.prompt)}}:{}),
      ...(p.enabled?scheduleTiming({...p,kind:'daily'}):{nextRunAt:null}),available:Boolean(this.schedule)};
  }
  #enqueue(change){
    const job=this.chain.then(change);
    this.chain=job.catch(()=>{});
    return job;
  }
  save(id,input){const scope=this.scope();return this.#enqueue(()=>this.commit(id,input,scope));}
  async commit(id,input,scope){
    z.string().uuid().parse(id);const v=topicScheduleInput.parse(input);
    const placement=topicStoragePlacement(this.service,id)??this.get(id).storage;
    const documentTask={topic:{topicId:id},feishuRoot:this.service.feishuSettings(),feishuApp:this.service.binding?.applicationSnapshot?.()};
    if(!placement&&this.service.store.setting(topicDocumentKey(documentTask))?.url)
      throw Object.assign(new Error('请刷新专题列表以核对原目录'),{status:409});
    const storage=placement??{rootName:TOPIC_FOLDER,flat:false};
    if(v.research.prompt&&!storage.flat)v.research.prompt=withTopicTotalMerge(v.research.prompt);
    topicMinuteWindow(new Date(), v.range ?? wholeDayTopicRange(v.lookbackDays));
    assertTopicAvailable(this.service,{topicId:id});
    if(scope!==this.scope())throw Object.assign(new Error('飞书目录或账号已变化，请重新设置'),{status:409});
    if(!this.schedule)throw Object.assign(new Error('当前宿主未启用官方 Schedule 服务'),{status:503});
    if(v.enabled)await this.service.binding.requireBound();
    if(scope!==this.scope())throw Object.assign(new Error('飞书目录或账号已变化，请重新设置'),{status:409});
    const key=scope+':'+id,old=this.all()[key]??{};
    let sessionId=old.sessionId;
    if(v.enabled&&!sessionId){sessionId=(await this.service.nativeSessions.createHostSession()).sessionId;const r=await this.host.sessionController.resolveAgent(sessionId);this.host.permissionPresets.set(r.agent.session,'danger-full-access');}
    if(v.enabled)await this.service.nativeSessions.bindSession(sessionId);
    assertTopicAvailable(this.service,{topicId:id});

    const plan={...v,topicId:id,scope,sessionId,storage,enabled:false};
    const persist=()=>this.service.store.saveSetting('topic-schedules',{...this.all(),[key]:plan});
    if(v.enabled){
      const endpoint=this.service.briefingSchedules.endpointFile;
      const prompt=`使用 Node.js 读取 ${JSON.stringify(endpoint)} 的 url，向该 url 加 /api/topics/trigger/${id} 发起 POST，Content-Type application/json，body ${JSON.stringify({scope})}。不要自行调研，平台会创建独立会话并通知用户。`;
      try{plan.record=await saveHostSchedule(this.schedule,sessionId,{title:'专题日报 · '+v.research.question,prompt,daily:{time:v.time+':00',time_zone:'Asia/Shanghai'}},old.record);}
      catch(error){this.service.store.saveSetting('topic-schedules',{...this.all(),[key]:Object.keys(old).length?{...old,sessionId}:{...v,topicId:id,scope,sessionId,storage,enabled:false}});this.service.store.runtimeLog('topic.schedule.failed',{phase:'schedule_save',code:typeof error.code==='string'?error.code:'SCHEDULE_SAVE_FAILED'},'error');throw scheduleFailure(error);}
    }
    if(!v.enabled&&old.record){try{await removeHostSchedule(this.schedule,sessionId,old.record.id);}catch(error){throw scheduleFailure(error);}}
    plan.enabled=v.enabled;plan.activatedAt=old.enabled&&old.time===v.time?old.activatedAt:new Date().toISOString();persist();return this.get(id);
  }
  async trigger(id,{scope=this.scope(),scheduledFor=Date.now()}={}){
    if(scope!==this.scope())throw Object.assign(new Error('专题日报绑定的账号或目录已切换'),{status:409});
    assertTopicAvailable(this.service,{topicId:id});
    const p=this.get(id);if(!p.enabled)throw Object.assign(new Error('专题日报未启用'),{status:409});
    const date=new Date(scheduledFor),day=topicScheduleDate(date),key=topicScheduleRequestKey(scope,id,day);
    this.service.topicDigest?.expect(scope,day,id);
    const old=this.service.store.request(key);if(old)return this.service.require(old.task_id);
    const input=topicTask({...p.research,topicId:id},date,p.range,p.storage);
    return this.service.createAuthorized(input,key,{scheduled:{kind:'topic',scheduledFor:date.toISOString()},topicScheduleScope:scope});
  }
  #assertScope(scope){
    if(scope!==this.scope())throw Object.assign(new Error('飞书目录或账号已变化，请重新核对专题'),{status:409});
  }
  async #disable(id,scope,{deleting=false}={}){
    this.#assertScope(scope);
    const key=scope+':'+id,old=this.all()[key];
    if(!old||(!deleting&&!old.enabled))return;
    if(!deleting)assertTopicAvailable(this.service,{topicId:id});
    if(old.record){
      const schedule=this.schedule;
      if(!schedule||!old.sessionId||!old.record.id)
        throw Object.assign(new Error('无法停止专题日报，请检查宿主自动化服务后重试'),{status:503});
      try{await removeHostSchedule(schedule,old.sessionId,old.record.id);}catch{
        throw Object.assign(new Error(deleting?'停止专题日报失败，尚未删除飞书文件，请重试':'关闭每日追踪失败，原有定时配置已保留，请重试'),{status:503});
      }
    }
    // Persist against the original scope even if it switched during host removal.
    // No research, document, session or task state is changed.
    const {record,...saved}=old;
    this.service.store.saveSetting('topic-schedules',{...this.all(),[key]:{...saved,enabled:false,nextRunAt:null}});
  }
  stop(id,scope){
    z.string().uuid().parse(id);
    return this.#enqueue(async()=>{
      await this.#disable(id,scope);
      this.#assertScope(scope);
      return this.get(id);
    });
  }
  removeTopic(id,scope){return this.#enqueue(()=>this.#disable(id,scope,{deleting:true}));}
  start() {
    void Promise.resolve(this.recoverMissed(0)).finally(() => this.service.topicDigest?.tick());
    if (this.service.nativeSessions) {
      this.catchUpTimer = setInterval(() => void this.recoverMissed(hostTriggerGrace), catchUpInterval);
      this.catchUpTimer.unref();
    }
  }
  async close() {
    clearInterval(this.catchUpTimer);
    await this.catchingUp;
  }
  recoverMissed(graceMs) {
    const binding = this.service.binding;
    if (this.service.closed || binding?.completing || binding?.configuring || binding?.registration?.busy) return;
    this.catchingUp ??= this.catchUpMissed(Date.now(), graceMs).catch(() => {
      this.service.store.runtimeLog('topic.catchup.failed', {code:'TOPIC_SCHEDULE_FAILED'}, 'warn');
    }).finally(() => { this.catchingUp = null; });
    return this.catchingUp;
  }
  async catchUpMissed(now = Date.now(), graceMs = 0) {
    for (const plan of Object.values(this.all())) {
      if (this.service.closed) return;
      if (!plan.enabled || plan.scope !== this.scope()) continue;
      const slot = Date.parse(previousScheduleRun({...plan, kind:'daily'}, now));
      if (!plan.activatedAt || Date.parse(plan.activatedAt) > slot || now - slot < graceMs) continue;
      const key = topicScheduleRequestKey(plan.scope, plan.topicId, topicScheduleDate(new Date(slot)));
      // The host may have advanced the schedule without creating a report.
      // Give its callback time, then recover the same slot using its request key.
      if (graceMs && this.service.store.request(key)) continue;
      try { await this.trigger(plan.topicId, {scope:plan.scope, scheduledFor:slot}); }
      catch (error) { this.service.store.runtimeLog('topic.catchup.failed', {code:error.code ?? 'TOPIC_SCHEDULE_FAILED'}, 'warn'); }
    }
  }
}
