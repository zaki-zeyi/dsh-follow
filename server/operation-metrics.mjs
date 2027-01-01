// Local joins use hashed keys. PostHog only receives random IDs, fixed categories and measurements.
import { topicProblem } from './topic-validation.mjs';
import { randomUUID } from 'node:crypto';
import { documentsFor } from './report-documents.mjs';
import { reportKind, modelFailure, modelHttpStatus, modelSignal } from './health-metrics.mjs';
import { diagnosticFields } from './diagnostic-fields.mjs';

const flag = value => typeof value==='boolean' ? value : undefined;
const actions = new Set(['model','model_catalog','root','root_import','location','company','topic','company_plan','topic_plan']);
const reason = (status,error) => diagnosticFields({},error).failure_reason ??
  ({400:'INVALID_INPUT',401:'AUTH_EXPIRED',403:'PERMISSION_DENIED',409:'CONFLICT',428:'USER_AUTH_REQUIRED',
    429:'RATE_LIMIT',503:'UNAVAILABLE'}[status] ?? 'UNKNOWN_ERROR');
const day = at => new Date(at+28800000).toISOString().slice(0,10);

function topicPlanFields(details,ok) {
  const error=details.hostError ?? details.error;
  const code=error?.scheduleCode ?? error?.code ?? error?.cause?.code;
  const status=error?.status ?? error?.cause?.status;
  return {
    schedule_ready:flag(details.scheduleReady),endpoint_ready:flag(details.endpointReady),
    readiness_gap:['schedule','endpoint','both'].includes(details.readinessGap) ? details.readinessGap : undefined,
    readiness_rechecks:[1,2,3].includes(details.readinessChecks) ? details.readinessChecks : undefined,
    period_changed:flag(details.periodChanged),
    plan_session_step:['preflight','create','resolve','preset','bind','ready'].includes(details.sessionStep)?details.sessionStep:undefined,
    plan_host_operation:['create','update','replace','delete'].includes(details.hostOperation)?details.hostOperation:undefined,
    plan_had_record:flag(details.hadRecord),plan_host_confirmed:flag(details.hostConfirmed),
    plan_error_kind:ok?undefined:['ServiceError','TypeError','RangeError','SyntaxError','TimeoutError','AbortError','ZodError','Error'].includes(error?.name)?error.name:'other',
    plan_error_code:['schedule_not_found','session/not-found','workspace/not-found','workspace/not-ready','registry/not-ready',
      'WORKSPACE_SESSION_OWNED','ERR_NOT_READY','ERR_SQLITE_ERROR','EACCES','EPERM','ENOENT','ETIMEDOUT','ECONNRESET','ENOSPC','EBUSY']
      .includes(code)?code:code?'other':undefined,
    plan_error_status:Number.isInteger(status) && status>=400 && status<=599 ? status : undefined,
  };
}

export function operationMetrics({state,save,hash,now,emit,env,guard}) {
  const event = (name,fields) => emit(name,{...env,...fields});
  const reportKey = id => 'operation-report:'+hash(id);
  const lookup = task => task?.id && state(reportKey(task.id))?.id;
  const dueKey = key => 'operation-due:'+hash(key);
  const planTypes = new Set(['company_daily','topic_daily']);
  function due(kind,key,slot,activation,taskId,verified=false) {
    if (!planTypes.has(kind) || !key || !Number.isSafeInteger(slot)) return;
    const start=Date.parse(activation);
    const at=Number.isFinite(start) ? Math.max(slot,start) : slot;
    if (at>now() || day(at)!==day(slot)) return;
    let due=state(dueKey(key));
    if (!due) {
      // Upgrading after an old task ran must not introduce a fictitious missed slot.
      const existing=taskId && state(reportKey(taskId));
      if (taskId && !existing) return;
      due={id:existing?.id ?? randomUUID(),at,kind};
      event('report_due',{report_id:due.id,report_kind:kind,due_at_ms:at,observed_lag_ms:Math.max(0,now()-at)});
      save(dueKey(key),due);
    }
    if (verified && !taskId && !due.verified) {
      event('report_progress',{report_id:due.id,report_kind:kind,result:'reused',elapsed_ms:Math.max(0,now()-due.at)});
      save(dueKey(key),{...due,verified:true});
    }
  }
  function created(task,key) {
    if (!task.cloudOnly) return;
    const kind=reportKind(task) ?? (task.topic ? 'topic' : task.industry ? 'company' : task.analysis ? 'analysis' : undefined);
    if (!kind || !task.id) return;
    const due=task.scheduled && key && state(dueKey(key));
    const row={id:due?.id ?? randomUUID(),at:due?.at ?? now(),kind,scheduled:Boolean(due),
      rootRevision:state('root-revision')?.id,modelRevision:state('model-revision')?.id};
    save(reportKey(task.id),row);
    event('report_progress',{report_id:row.id,report_kind:kind,result:'created',scheduled:row.scheduled,
      wechat_enabled:Boolean(task.wechatGeneration),elapsed_ms:Math.max(0,now()-row.at)});
  }
  function outcome(task,result,metrics) {
    const row=state(reportKey(task.id));
    if (!row?.kind) return;
    if (metrics.document_verified && result==='success') { ready('root'); ready('feishu'); }
    const documents=result==='success' ? documentsFor(task) : [];
    const digest=result==='success' && task.topicDigest;
    const feishu=digest ? 1 : documents.filter(d=>d.separate).length+Number(documents.some(d=>!d.separate));
    const wechat=task.wechatGeneration ? (digest ? 1 : documents.length) : 0;
    event('report_progress',{report_id:row.id,report_kind:row.kind,result,scheduled:row.scheduled,
      trace_id:metrics.trace_id,sequence:(row.sequence ?? 0)+1,elapsed_ms:Math.max(0,now()-row.at),
      expected_feishu:feishu,expected_wechat:wechat,wechat_enabled:Boolean(task.wechatGeneration),
      root_changed:row.rootRevision!==state('root-revision')?.id,model_changed:row.modelRevision!==state('model-revision')?.id,
      after_root_change:!!row.rootRevision,after_model_change:!!row.modelRevision,
      write_access:metrics.document_verified && result==='success' ? 'verified' :
        metrics.failure_reason==='PERMISSION_DENIED' && metrics.ai_failure_stage==='feishu_write' ? 'denied' : 'unknown',
      model_active_at_start:metrics.model_active_at_start,model_signal:metrics.model_signal,
      model_code:metrics.model_code,model_error_source:metrics.model_error_source,model_http_status:metrics.model_http_status,
      failure_reason:metrics.failure_reason,failure_source:metrics.failure_source,last_completed_step:metrics.last_completed_step,
      failure_kind:metrics.failure_kind,delivery_state:metrics.delivery_state});
    save(reportKey(task.id),{...row,sequence:(row.sequence ?? 0)+1});
  }
  // Use the existing random submission key locally only. Never transmit a
  // browser-provided value or link telemetry to a document or Feishu identity.
  function driveRecovery(action,key,result) {
    if (!['topic','company'].includes(action) || typeof key!=='string' ||
        !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(key) ||
        !['blocked','started','cancelled','still_missing','scope_changed','verified','submitted','failed'].includes(result)) return;
    const local='drive-recovery:'+hash(action+':'+key);
    const prior=state(local);
    const flow=prior ?? {id:randomUUID(),at:now()};
    if (!prior) save(local,flow);
    event('drive_recovery',{action,drive_flow_id:flow.id,result,elapsed_ms:Math.max(0,now()-flow.at)});
  }
  function validationFields(code,source) {
    const problem=typeof code==='string' && topicProblem(code);
    return problem ? {validation_field:problem.field,validation_rule:problem.rule,validation_source:source} : {};
  }
  function topicValidation(code) {
    const fields=validationFields(code,'client');
    if (fields.validation_field) event('topic_validation',{...fields,failure_reason:'INVALID_INPUT'});
  }
  function action(action) {
    if (!actions.has(action)) return;
    const start=now(), id=randomUUID();
    event('setup_action',{action,action_id:id,result:'started'});
    return guard((status,details={})=>{
      const ok=status>=200 && status<300;
      if (ok && ['root','root_import'].includes(action) && details.changed) save('root-revision',{id});
      const check=details.read;
      const auto=['initial','after_root'].includes(details.phase);
      const result=auto && details.plan==='waiting_root'?'pending':auto && details.plan==='skipped'?'skipped':ok?'success':'failed';
      event('setup_action',{action,action_id:id,result,
        ...(action==='topic' ? validationFields(details.validation,'server') : {}),
        ...(action==='topic_plan' ? topicPlanFields(details,ok) : {}),
        plan_phase:auto || details.phase==='manual' ? details.phase : undefined,
        plan_reason:['root_pending','unverified','scope_changed','existing','deleted','manual','cancelled','precheck',
          'host_unavailable','authorization','session','host_save','host_remove','persist','confirmed'].includes(details.reason) ? details.reason : undefined,
        host_called:flag(details.hostCalled),root_ready:flag(details.rootReady),
        root_wait_ms:Number.isSafeInteger(details.waitMs) && details.waitMs>=0 ? details.waitMs : undefined,
        elapsed_ms:Math.max(0,now()-start),http_status:!auto && Number.isInteger(status) && status>=100 && status<600 ? status : undefined,
        failure_reason:ok && check!==false ? undefined : reason(status,details.error),
        read_access:check===true ? 'verified' :
          check===false ? 'failed' : undefined,root_changed:flag(details.changed),
        enabled:flag(details.enabled),model_available:flag(details.available),
        plan_result:['enabled','failed','unconfirmed','existing','unchanged','skipped','pending','disabled','waiting_root'].includes(details.plan) ? details.plan : undefined,
        report_id:lookup(details.task)});
    });
  }
  function modelGuard(result, delay, cause, count) {
    if (!['authentication','rate_limit','confirmed','network','network_recovered','network_changed'].includes(result)) return;
    event('model_guard',{result,model_code:['NETWORK_ERROR','AI_TIMEOUT'].includes(cause)?cause:undefined,
      consecutive_failures:[2,3,4].includes(count)?count:undefined,
      backoff_ms:['rate_limit','network'].includes(result) && [300000,900000,1800000].includes(delay) ? delay : undefined});
  }
  function modelSelection(switched) {
    const failure=state('model-revision')?.failure;
    save('model-revision',{id:randomUUID(),switched:!!switched,pending:true,at:now(),
      failure:failure && {...failure,switched:failure.switched || !!switched}});
  }
  function modelTurn(end,error) {
    const selection=state('model-revision');
    if (!selection || !['completed','error'].includes(end)) return;
    const success=end==='completed', diagnostic=success?undefined:modelFailure(error);
    const code=diagnostic?.category;
    let failure=selection.failure;
    if (selection.pending) {
      event('model_first_call',{result:success?'success':'failed',switched:selection.switched,
        selection_id:selection.id,model_code:code,model_error_source:diagnostic?.source,
        model_signal:diagnostic ? modelSignal(error) : undefined,
        model_http_status:diagnostic ? modelHttpStatus(error) : undefined,
        elapsed_ms:Number.isSafeInteger(selection.at)?Math.max(0,now()-selection.at):undefined});
      // A sequence of failed selections is one outage, resolved by an actual completed turn.
      if (!success) failure ??= {id:selection.id,at:now(),code,switched:false};
    } else if (!failure || !success) return;
    if (success && failure) {
      event('model_recovery',{selection_id:failure.id,model_code:failure.code,switched:failure.switched,
        recovery_ms:Math.max(0,now()-failure.at)});
      failure=undefined;
    }
    save('model-revision',{...selection,pending:false,failure});
  }
  // Count readiness on evidence only. A completed model turn also covers host defaults.
  function ready(step) {
    if (!['feishu','root','model'].includes(step)) return;
    const seen=state('setup-ready') ?? {};
    if (seen[step]) return;
    seen[step]=true;
    event('setup_ready',{step,complete:!!(seen.feishu && seen.model && seen.root)});
    save('setup-ready',seen);
  }
  function connection(details,pending) {
    if (!['restored','disconnected','reconnecting','offline'].includes(details.status)) return;
    const count=Number.isSafeInteger(pending) && pending>=0 ? Math.min(pending,10000) : 0;
    event('wechat_connection',{result:details.status,pending_count:count,
      outage_ms:Number.isSafeInteger(details.durationMs) && details.durationMs>=0 ? details.durationMs : undefined});
  }
  function rootCheck(source,result,task) {
    if (!['receipt','discovery'].includes(source) || !['ready','missing','failed','scope_required'].includes(result)) return;
    if (!task && state('root-discovery')?.result===result) return;
    if (!task) save('root-discovery',{result});
    event('root_check',{source,result,report_id:lookup(task)});
  }
  function dispatch(key,reason,detail) {
    const dispatch_reason=['account_changed','root_changed','root_unconfirmed','unknown_scope','plan_changed',
      'create_conflict','default_discovered','authorization_restored'].includes(detail) ? detail : undefined;
    const row=state(dueKey(key));
    if (!row || (row.reason===reason && row.dispatch_reason===dispatch_reason) || (reason==='attempt' && row.attempted) ||
        !['offline','conflict','authorization','backoff','attempt','failed','started','reused','prior_binding'].includes(reason)) return;
    event('report_dispatch',{report_id:row.id,report_kind:row.kind,dispatch_state:reason,dispatch_reason,elapsed_ms:Math.max(0,now()-row.at)});
    save(dueKey(key),{...row,reason,dispatch_reason,attempted:row.attempted || reason==='attempt'});
  }
  function wechatGuide(generation,result,elapsed) {
    if (!generation || !['shown','skipped','activated'].includes(result)) return;
    const key='wechat-guide:'+hash(generation), id=state(key)?.id ?? randomUUID();
    save(key,{id});
    event('wechat_guide',{guide_id:id,result,elapsed_ms:Number.isSafeInteger(elapsed)&&elapsed>=0?elapsed:undefined});
  }
  return {topicValidation:guard(topicValidation),policyBlocked:guard(()=>event('binding_policy',{channel:'feishu',result:'repeat_blocked'})),
    driveRecovery:guard(driveRecovery),wechatGuide:guard(wechatGuide),rootCheck:guard(rootCheck),dispatch:guard(dispatch),due:guard(due),created:guard(created),outcome:guard(outcome),reportId:guard(lookup),
    action:guard(action),modelGuard:guard(modelGuard),modelSelection:guard(modelSelection),modelTurn:guard(modelTurn),ready:guard(ready),connection:guard(connection)};
}
