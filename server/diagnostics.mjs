import { reportFailure } from './report-failure.mjs';
import { operationMetrics } from './operation-metrics.mjs';
import { startupFields, exitContext, resourceFields } from './runtime-diagnostics.mjs';
import { modelPause } from './native-model-failure.mjs';
import { gapReason } from './report-coverage.mjs';
import { researchFields, interruptReason } from './research-trace.mjs';
import { modelCategory as categoryOf, safeModelSignal, timing, sessionFields, reportKind } from './health-metrics.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { release } from 'node:os';
import { frames, storedFrames } from './diagnostic-stack.mjs';

import { diagnosticFields, saveFields, networkFields } from './diagnostic-fields.mjs';
// Only constants and typed measurements cross the diagnostic boundary.
const catalog = new Map([
  ['runtime.start_failed', ['runtime','startup','START_FAILED','插件启动失败','P0']],
  ['runtime.unexpected', ['runtime','shutdown','UNCLEAN_EXIT','上次运行未确认正常关闭','P0']],
  ['runtime.storage', ['storage','write','DATABASE_WRITE_FAILED','本地写入失败','P0']],
  ['runtime.request', ['runtime','request','REQUEST_FAILED','工作台请求异常','P2']],
  ['task.failed', ['research','research','TASK_FAILED','调研执行失败','P1']],
  ['publication.failed', ['archive','publish','ARCHIVE_FAILED','报告归档失败','P1']],
  ['cloud.save.worker_failed', ['archive','worker','SAVE_WORKER_FAILED','保存队列执行失败','P1']],
  ['cloud.save.stopped', ['archive','write','DOC_WRITE_STOPPED','文档保存已暂停','P1']],
  ['cloud.save.retry', ['archive','write','DOC_WRITE_RETRY','文档保存等待重试','P3']],
  ['topic.daily.dispatch_failed', ['topic','schedule','DAILY_DISPATCH_FAILED','专题日报调度失败','P1']],
  ['topic.digest.worker_failed', ['digest','digest','DIGEST_FAILED','汇总任务失败','P1']],
  ['topic.digest.retry', ['digest','retry','DIGEST_RETRY','汇总任务等待重试','P3']],
  ['topic.catchup.failed', ['topic','schedule','CATCHUP_FAILED','补发调度失败','P1']],
  ['briefing.schedule.auto_enable.failed', ['briefing','schedule','SCHEDULE_FAILED','简报计划启用失败','P1']],
  ['topic.schedule.auto_enable.failed', ['topic','schedule','SCHEDULE_FAILED','专题计划启用失败','P1']],
  ['feishu.index.failed', ['feishu','cloud_read','INDEX_FAILED','资料索引同步失败','P2']],
  ['feishu.directories.failed', ['feishu','directory','DIRECTORY_FAILED','飞书目录访问失败','P2']],
  ['feishu.registration.failed', ['feishu','registration','REGISTRATION_FAILED','飞书应用登记失败','P1']],
  ['feishu.conflict', ['feishu','authorization','FEISHU_CONFLICT','飞书绑定或注册操作冲突','P2']],
  ['feishu.cli.required', ['feishu','setup','CLI_REQUIRED','绑定前需要准备飞书 CLI','P3']],
  ['feishu.auth.failed', ['feishu','authorization','AUTH_FAILED','飞书授权失败','P1']],
  ['feishu.receive', ['feishu_chat','receive','IM_RECEIVE_FAILED','飞书监听连接失败','P2']],
  ['feishu.identity', ['feishu_chat','verify','IM_VERIFY_FAILED','私聊身份校验失败','P2']],
  ['feishu.command', ['feishu_chat','command','IM_COMMAND_FAILED','工作台指令执行失败','P2']],
  ['feishu.agent', ['feishu_chat','agent','AI_CALL_FAILED','AI 会话调用失败','P2']],
  ['feishu.parse', ['feishu_chat','parse','IM_PARSE_FAILED','无法解析模型指令','P2']],
  ['feishu.send', ['feishu_chat','send','IM_SEND_FAILED','飞书私聊发送失败','P2']],
  ['feishu.unconfirmed', ['feishu_chat','confirm','IM_SEND_UNCONFIRMED','飞书未确认送达','P2']],
  ['feishu.notification.failed', ['feishu','notify','NOTIFICATION_FAILED','飞书报告通知失败','P1']],
  ['wechat.notification.failed', ['wechat','notify','NOTIFICATION_FAILED','微信报告通知失败','P2']],
  ['wechat.agent', ['wechat','agent','AI_CALL_FAILED','微信 AI 会话调用失败','P2']],
  ['wechat.session', ['wechat','session','WECHAT_SESSION_EXPIRED','微信会话失效','P1']],
  ['wechat.receive', ['wechat','receive','IM_RECEIVE_FAILED','微信消息接收失败','P2']],
  ['wechat.send', ['wechat','send','IM_SEND_FAILED','微信消息发送失败','P2']],
]);
const actions = new Set('receive verify command agent parse send confirm fallback sent queued running research dispatch saving report publish agent_delivery done failed ready interrupted retry schedule startup shutdown request write notify worker directory authorization registration cloud_read digest session'.split(' '));
const features = new Set('task company topic analysis material briefing digest retry publish schedule feishu_chat wechat'.split(' '));
const triggers = new Set(['manual','scheduled','feishu','wechat','system']);
const safeVersion = value => typeof value === 'string' && /^v?\d{1,4}\.\d{1,4}\.\d{1,5}(?:-(?:rc|beta|alpha)\.?\d{1,4})?$/.test(value) ? value : 'unknown';
const number = n => Number.isSafeInteger(n) && n >= 0 && n <= 2147483647 ? n : undefined;
const hash = text => createHash('sha256').update(text).digest('hex').slice(0,24);
export function taskModule(task) {
  return task.topicDigest ? 'digest' : task.briefing ? 'briefing' : task.internal ? 'material' :
    task.analysis ? 'analysis' : task.topic ? 'topic' : task.industry ? 'company' : 'task';
}
export const validRepairId=value=>typeof value==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
export function diagnostics(db, { now, emit, version, dshVersion, previousVersion }) {
  db.exec(`CREATE TABLE IF NOT EXISTS diagnostic_log(seq INTEGER PRIMARY KEY, at INTEGER, trace TEXT, body TEXT, bytes INTEGER);
    CREATE INDEX IF NOT EXISTS diagnostic_time ON diagnostic_log(at);
    CREATE TABLE IF NOT EXISTS diagnostic_group(fingerprint TEXT PRIMARY KEY, until_ms INTEGER, first_trace TEXT);
    CREATE TABLE IF NOT EXISTS diagnostic_state(key TEXT PRIMARY KEY, at INTEGER, body TEXT);`);
  const state = key => JSON.parse(db.prepare('SELECT body FROM diagnostic_state WHERE key=?').get(key)?.body ?? 'null');
  const save = (key,data) => db.prepare('INSERT OR REPLACE INTO diagnostic_state VALUES(?,?,?)').run(key,now(),JSON.stringify(data));
  const forget = key => db.prepare('DELETE FROM diagnostic_state WHERE key=?').run(key);
  const env = { deployment_environment:'production', plugin_version:safeVersion(version), dsh_version:safeVersion(dshVersion),
    node_version:process.versions.node, os:process.platform, arch:process.arch, os_version:release().match(/^\d+(?:\.\d+){0,3}/)?.[0] };
  const guard = fn => (...args) => { try { return fn(...args); } catch { /* Diagnostics must never break an operation. */ } };
  const ops=operationMetrics({state,save,hash,now,emit,env,guard});
  const limit = 50 * 1024 * 1024;
  function prune() {
    db.prepare('DELETE FROM diagnostic_log WHERE at < ?').run(now()-30*86400000);
    db.prepare('DELETE FROM diagnostic_state WHERE at < ?').run(now()-7*86400000);
    db.prepare('DELETE FROM diagnostic_group WHERE until_ms <= ?').run(now());
  }
  prune();
  function log(data) {
    const body = JSON.stringify(data);
    db.prepare('INSERT INTO diagnostic_log(at,trace,body,bytes) VALUES(?,?,?,?)').run(now(),data.trace_id,body,Buffer.byteLength(body));
    if (db.prepare('SELECT sum(bytes) AS n FROM diagnostic_log').get().n > limit)
      db.exec('DELETE FROM diagnostic_log WHERE seq IN (SELECT seq FROM diagnostic_log ORDER BY seq LIMIT 512)');
  }
  function begin(trigger='system') {
    return { id:randomUUID(), start:now(), trigger:triggers.has(trigger)?trigger:'system', steps:[] };
  }
  function step(ctx,action) {
    if (!ctx || !actions.has(action) || ctx.steps.at(-1)?.action === action) return;
    ctx.steps.push({action, ms:Math.max(0,now()-ctx.start)});
    ctx.steps = ctx.steps.slice(-20);
  }
  function failure(name, details={}, error, ctx=begin(), module) {
    if (!catalog.has(name)) return;
    const [area,stage,base,description,priority] = catalog.get(name);
    const status = error?.status ?? error?.httpStatus ?? details.httpStatus;
    let code = base, message = description;
    if (error?.code==='AI_TIMEOUT' || error?.name === 'TimeoutError' || ['ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT'].includes(error?.code)) {
      code = stage === 'agent' || error?.code==='AI_TIMEOUT' ? 'AI_TIMEOUT' : 'NETWORK_TIMEOUT'; message = '等待响应超时';
    } else if (status === 429) { code='RATE_LIMIT'; message='请求被限流'; }
    else if (status === 403) { code='PERMISSION_DENIED'; message='访问被拒绝'; }
    else if (error?.code === 'ENOSPC') { code='DISK_FULL'; message='磁盘空间不足'; }
    else if (['ECONNRESET','ENOTFOUND','EAI_AGAIN','ECONNREFUSED'].includes(error?.code)) { code='NETWORK_FAILED'; message='网络连接失败'; }
    const type = error instanceof Error ? (['TypeError','RangeError','SyntaxError','TimeoutError','ServiceError','AggregateError'].includes(error.name) ? error.name : 'Error') : undefined;
    const stack = name==='runtime.unexpected' ? storedFrames(details.previous?.errorFrames) : frames(error);
    const fields = diagnosticFields(details,error);
    if (fields.operation==='binding_status' && area==='feishu') {
      if (number(details.cliExitCode)<=255) fields.cli_exit_code=details.cliExitCode;
      if (['valid','invalid_json','invalid_schema','no_output','rejected'].includes(details.responseKind))
        fields.cli_response_kind=details.responseKind;
    }
    if (fields.model_code==='QUOTA_EXCEEDED') { code='QUOTA_EXCEEDED'; message='模型额度不足'; }
    if (name === 'feishu.receive') {
      fields.listener_cause=['spawn','exit','timeout','process_error','stdin','stdout','stderr','permission','probe_missing'].includes(details.listenerCause) ? details.listenerCause : undefined;
      fields.listener_config=['verified','not_checked','configuration','invalid_config','app_credentials']
        .includes(details.listenerConfig) ? details.listenerConfig : undefined;
      fields.listener_issue=['invalid_config','filesystem','executable_missing','tls_proxy','websocket','subscription','app_credentials','scope','access','usage','arguments','configuration','busy','auth','network','other','no_output']
        .includes(details.listenerIssue) ? details.listenerIssue : undefined;
      fields.listener_ready=typeof details.ready==='boolean' ? details.ready : undefined;
      fields.listener_exit_code=number(details.exitCode)<=255 ? details.exitCode : undefined;
      fields.listener_signal=['SIGKILL','SIGTERM','SIGINT','SIGABRT','SIGHUP','SIGPIPE','SIGSEGV'].includes(details.signal) ? details.signal : undefined;
    }
    if (name==='wechat.agent' || name==='feishu.agent') {
      if (error?.turnFailure) fields.model_code=categoryOf({code:error.turnFailure});
      fields.model_cooldown_ms=number(details.cooldownMs);
    }
    if (name === 'wechat.receive') Object.assign(fields,networkFields(error,details));
    if (name==='feishu.registration.failed') {
      Object.assign(fields,credentialFields(details));
      fields.registration_step=registrationStep(details.registrationStep ?? details.phase);
      fields.failure_reason=diagnosticFields({},{code:details.code}).failure_reason;
    }
    if (name==='feishu.index.failed') {
      fields.index_kind=['analysis','library'].includes(details.operation)?details.operation:undefined;
      fields.failure_reason=diagnosticFields({},{code:details.code}).failure_reason;
      fields.index_refresh=typeof details.refresh==='boolean' ? details.refresh : undefined;
    }
    if (name==='feishu.auth.failed' && fields.failure_reason==='FEISHU_POLICY_RESTRICTED')
      fields.policy_source=policySource(details.policySource);
    if (name==='cloud.save.retry' || name==='cloud.save.stopped') {
      Object.assign(fields,saveFields(details));
      fields.save_recovery_result=details.retryState==='exhausted' ? 'exhausted' : details.retryState==='stopped' ? 'stopped' : 'waiting';
    }
    if (name==='topic.daily.dispatch_failed') {
      fields.dispatch_reason=['duplicate_folder','period_conflict','truncated','missing_folder','folder_mismatch','deleted',
        'duplicate_report','unverified','invalid_link','deletion_changed','empty_document','prior_binding','conflict',
        'authorization','transient'].includes(details.dispatchReason) ? details.dispatchReason : 'unknown';
      fields.consecutive_failures=number(details.consecutive);
      fields.plan_changed=details.planChanged===true;
      fields.existing_report=typeof details.existingReport==='boolean' ? details.existingReport : undefined;
      fields.dispatch_stopped=details.paused===true;
    }
    if (name==='feishu.notification.failed' && (details.deliveryKey || details.taskId))
      fields.delivery_trace_id=deliveryTrace('feishu:'+(details.deliveryKey ?? details.taskId));
    if (name === 'wechat.notification.failed') {
      Object.assign(fields,wechatTransport(details.transport));
      if (details.deliveryKey) fields.delivery_trace_id=deliveryTrace(details.deliveryKey);
      if (['digest','topic_daily','company_daily','company_weekly'].includes(details.reportKind)) fields.report_kind = details.reportKind;
      for (const key of ['ret','errcode']) {
        if (Number.isInteger(details[key]) && Math.abs(details[key]) < 1e10) fields['wechat_'+key] = details[key];
      }
      if (['rejected','timeout','network','unconfirmed','expired'].includes(details.code)) fields.delivery_reason = details.code;
      if (Number.isInteger(status) && status >= 100 && status <= 599) {
        fields.http_status = status;
        fields.status_source = 'wechat';
      }
    }
    if (Number.isInteger(status) && status>=400 && status<=599) {
      if (area==='wechat' && error?.httpStatus) fields.status_source='wechat';
      else if (name==='feishu.conflict' || name==='feishu.auth.failed' || error?.name==='ServiceError' || error?.saveStep)
        fields.status_source='workbench';
    }
    if (name==='runtime.start_failed') {
      code=base;
      message=description;
      Object.assign(fields,startupFields(details,error),{startup_diagnostic_id:ctx.id.replaceAll('-','').slice(0,12)});
    }
    if (name==='runtime.unexpected' && details.previous) {
      Object.assign(fields,exitContext(details.previous,env));
      Object.assign(fields,sessionFields(details.previous,now()),{previous_version:safeVersion(details.previous.version)});
    }
    if (details.task && (name==='task.failed' || name==='publication.failed')) {
      Object.assign(fields,timing(details.task,now()),researchFields(details.terminal),receiptFields(details.terminal));
      Object.assign(fields,taskFailureFields(details.task,details.terminal,error));
      if (details.interrupt_reason) fields.interrupt_reason=interruptReason(details.interrupt_reason);
    }
    const parent = details.taskId && area === 'archive' ? state('task:'+hash(details.taskId))?.ctx?.id : undefined;
    if (parent) fields.task_trace_id = parent;
    if (Number.isFinite(details.firstFailureAt)) fields.save_wait_ms=number(now()-details.firstFailureAt);
    if (details.retryState === 'waiting') fields.next_retry_ms = number(details.delayMs);
    if (number(details.supplements) !== undefined) fields.supplement_count = details.supplements;
    const areaName = features.has(module) ? module : area;
    const fingerprint = hash([areaName,stage,code,type,fields.save_step,fields.save_role,
      fields.operation,fields.registration_step,fields.index_kind,fields.conflict_reason,fields.dispatch_reason,fields.dispatch_stopped,
      ...(fields.listener_cause ? [fields.listener_cause,fields.listener_exit_code,fields.listener_signal,fields.listener_issue] : []),
      ...(fields.directory_result ? [fields.directory_result,fields.directory_reason] : []),
      ...(fields.operation==='binding_status' ? [fields.cli_exit_code,fields.cli_response_kind] : []),fields.lookup_result,fields.create_result,fields.workspace_step,fields.workspace_error_kind,
      fields.network_error_code,fields.agent_failure_reason,fields.document_verification_step,fields.startup_step,fields.startup_code,fields.exit_context,fields.exit_evidence,fields.last_phase,fields.task_failure_stage,fields.model_http_status,fields.model_code,fields.turn_end,fields.failure_reason,fields.receipt_error,fields.receipt_last_error,fields.vendor_code,
      number(status),...(name==='wechat.notification.failed' ? [fields.wechat_ret,fields.wechat_errcode,fields.delivery_reason,fields.report_kind,fields.wechat_ack,fields.send_network_code,fields.send_stage] : []),
      stack[0]?.filename,stack[0]?.lineno].join('|'));
    step(ctx,stage);
    const severity=name==='runtime.unexpected' && !['uncaught','exit_nonzero'].includes(fields.exit_evidence) ? 'P2' : priority;
    const data = { ...env, code, stage, module:areaName, message, severity, fingerprint, trace_id:ctx.id,
      trigger:ctx.trigger, duration_ms:number(details.durationMs) ?? number(now()-ctx.start),
      retry_count:number(details.attempt) ?? 0, recovered:false, exception_type:type,
      http_status:Number.isInteger(status) && status>=400 && status<=599 ? status : undefined,
      ...fields,
      breadcrumbs:ctx.steps, stack_trace:stack, occurrences:1 };
    log(data);
    const poll=name==='wechat.receive' && ctx.trigger==='wechat';
    if (poll && data.retry_count>0) {
      // First failure goes out immediately. Further polls in this continuous
      // outage share a summary per cause and half-hour, even across 5m buckets.
      const window=Math.floor((now()-ctx.start)/1800000);
      emit('error_summary',data,{aggregate:[version,ctx.id,window,fingerprint].join(':'),
        due:ctx.start+(window+1)*1800000});
      return {fingerprint,trace_id:ctx.id,module:areaName,code,stage,...fields};
    }
    const group = db.prepare('SELECT * FROM diagnostic_group WHERE fingerprint=?').get(fingerprint);
    const repeat = !poll && group && group.until_ms>now();
    if (!repeat) db.prepare('INSERT OR REPLACE INTO diagnostic_group VALUES(?,?,?)').run(fingerprint,now()+300000,ctx.id);
    const until = repeat ? group.until_ms : now()+300000;
    if (repeat || severity==='P3') {
      // Save jobs have independent traces, even for the same document role.
      const groupKey = fields.delivery_trace_id ? fingerprint+':'+fields.delivery_trace_id : area==='archive' || name==='task.failed' || name==='wechat.receive' ? fingerprint+':'+ctx.id : fingerprint;
      emit('error_summary',data,{ aggregate:version+':'+groupKey+':'+until, due:until });
    } else {
      emit('error_summary',data);
      if (type) emit('$exception',{ ...data, $exception_fingerprint:[fingerprint],
        $exception_list:[{ type, value:message, mechanism:{handled:true,type:'generic'},
          ...(stack.length ? {stacktrace:{type:'raw',frames:stack.slice().reverse()}} : {}) }] });
    }
    return { fingerprint, trace_id:ctx.id, module:areaName, code, stage, ...fields };
  }
  // A separate anonymous join key preserves the existing counting IDs across upgrades.
  function deliveryTrace(id) {
    const key='wechat-delivery:'+hash(id);
    const trace=state(key)?.id ?? randomUUID();
    save(key,{id:trace});
    return trace;
  }
  function recover(previous,retries,firstFailure) {
    if (!previous) return;
    const data={ ...previous, recovered:true, retry_state:'recovered', next_retry_ms:undefined,
      recovery_ms:number(now()-firstFailure), retry_count:number(retries) ?? 1, ...env };
    log(data); emit('error_recovered',data);
  }
  // A stable random metric_id per report or channel delivery. Never send
  // task IDs, recipient IDs, URLs, errors or provider payloads to PostHog.
  function wechatTransport(details) {
    if (!details) return {};
    return {
      ...(['direct','with_context','unknown'].includes(details.rejectionContext) ? {
        wechat_rejection_context:details.rejectionContext,
        rejected_after_reply:details.afterReply===true,
      } : {}),
      wechat_prior_sent_in_context:number(details.priorSent),
      send_stage:['before_request','not_connected','request','http_response','response_body','ack_check','acknowledged']
        .includes(details.stage) ? details.stage : undefined,
      send_elapsed_ms:number(details.elapsed),
      send_network_code:details.networkCode ? networkFields({code:details.networkCode}).network_error_code : undefined,
      send_response_type:['json','html','text','missing','other'].includes(details.responseType)?details.responseType:undefined,
      send_parse_state:['parsed','invalid_json','timeout','interrupted'].includes(details.parseState)?details.parseState:undefined,
      send_connection:['replaced','closed','connected','disconnected'].includes(details.connection)?details.connection:undefined,
      send_http_status:Number.isInteger(details.httpStatus) && details.httpStatus>=100 && details.httpStatus<=599 ? details.httpStatus : undefined,
      wechat_ack:['confirmed','implicit','invalid_json','invalid_body','invalid_code','missing_code','rejected',
        'timeout','aborted','body_interrupted','unconfirmed'].includes(details.ackState)?details.ackState:undefined,
    };
  }
  function deliveryKind(channel,t={}) {
    return reportKind(t) ?? (channel!=='wechat' ? undefined :
      t.topic ? 'topic' : t.industry ? 'company' : t.analysis ? 'analysis' : undefined);
  }
  function retryStatus(channel,id,t,{state:status,attempts=0,manual=false,replyAge,pending,hasContext,replyReason,transport,queueMs,recoveryTrigger}) {
    if (!id || !['report','feishu','wechat'].includes(channel) ||
        !['success','no_updates','partial','waiting','unknown','network','authorization','restart',
          'quota','model_auth','model_missing','exhausted','stopped','interrupted','reply'].includes(status)) return;
    const key = 'recovery:'+hash(channel+':'+id);
    const last = state(key);
    const count = number(attempts) ?? 0;
    const rejectedAgain=channel==='wechat' && status==='reply' && transport?.afterReply===true &&
      ['direct','with_context','unknown'].includes(transport?.rejectionContext);
    const waitReason=channel==='wechat' && status==='reply' ?
      ['current_rejected','prior_rejection'].includes(replyReason) ? replyReason : 'unknown' : last?.waitReason;
    if (!rejectedAgain && last?.status === status && last.count === count && last.manual === manual && last.waitReason===waitReason &&
        !(channel==='wechat' && typeof hasContext==='boolean' && last.hasContext!==hasContext)) return;
    const at = now(), start = last?.start ?? at;
    const replySince = last?.replySince ?? (status==='reply' ? at : undefined);
    const resumed=replySince!=null && !['reply','network','authorization'].includes(status);
    const replyWait = last?.replyWait ?? (resumed ? number(at-replySince) : undefined);
    const retriedAfterReply=resumed && waitReason==='current_rejected';
    const paused = ['network','authorization','restart','reply'].includes(status);
    const delivered = ['success','no_updates'].includes(status);
    const first = last?.first ?? (waitReason==='current_rejected' ? 'failed' : paused ? undefined : delivered ? 'success' :
      status === 'unknown' ? 'unknown' : 'failed');
    const row = {replyRejections:(number(last?.replyRejections) ?? 0)+Number(rejectedAgain),
      retried:(!manual && (count>0 || retriedAfterReply || rejectedAgain)) || Boolean(last?.retried),metric_id:last?.metric_id ?? randomUUID(),sequence:(last?.sequence ?? 0)+1,
      start,status,count,first,manual,waitReason,hasContext:typeof hasContext==='boolean' ? hasContext : undefined,replySince,replyWait,offline:status === 'network' || Boolean(last?.offline),
      unknown:status === 'unknown' || Boolean(last?.unknown),
      exhausted:status === 'exhausted' || Boolean(last?.exhausted)};
    emit('retry_status',{...env,channel,report_id:ops.reportId(t),metric_id:row.metric_id,sequence:row.sequence,
      ...(channel==='report' ? {
        ...retryFields(t),
        retry_stop_reason:status==='stopped' && ['delivery_unverified','directory_mismatch'].includes(t?.reportRetry?.reason) ? t.reportRetry.reason : undefined,
        model_switch_retry:t?.retrySource ? t.retrySource==='model_switch' : t?.dailyRecovery?.modelChanged===true,
        rate_limited:t?.reportRetry?.rateLimited===true,backoff_ms:status==='waiting'?number(t?.reportRetry?.nextAt-at):undefined} : {}),
      ...(channel==='feishu' ? {delivery_trace_id:deliveryTrace('feishu:'+id)} : {}),
      ...(channel==='wechat' ? {delivery_trace_id:deliveryTrace(id),...wechatTransport(transport),
        has_chat_context:typeof hasContext==='boolean' ? hasContext : undefined,
        queue_wait_ms:number(queueMs),
        queue_result:number(queueMs)===undefined ? undefined : delivered ? 'delivered' :
          paused || status==='waiting' ? 'pending' : status==='unknown' ? 'unconfirmed' : 'failed',
        recovery_trigger:['manual','timer','startup','reply','connected'].includes(recoveryTrigger) ? recoveryTrigger : undefined,
        pending_count:Number.isSafeInteger(pending) && pending>=0 ? Math.min(10000,pending) : undefined,
        reply_age_bucket:!Number.isFinite(replyAge) || replyAge<0 ? 'unknown' :
          replyAge<3600000 ? 'under_hour' : replyAge<86400000 ? 'under_day' : replyAge<604800000 ? 'under_week' : 'older'} : {}),
      report_kind:deliveryKind(channel,t ?? {}),module:taskModule(t ?? {}),retry_state:status,retry_count:count,
      first_result:first,was_offline:row.offline,was_unknown:row.unknown,was_exhausted:row.exhausted,
      manual,was_retried:row.retried,auto_recovered:delivered && !manual && (count>0 || retriedAfterReply) && !row.exhausted,
      ...(channel==='wechat' && replySince!=null ? {waited_for_reply:true,
        reply_wait_ms:replyWait,reply_wait_reason:waitReason,reply_rejection_count:row.replyRejections,
        reply_resume:resumed ? manual ? 'manual' : retriedAfterReply ? 'retry' :
          waitReason==='prior_rejection' ? 'deferred' : 'unknown' : undefined,
        reply_delivery_result:status} : {}),
      recovery_ms:delivered && last ? number(at-start) : undefined});
    save(key,row);
  }
  // task_completed, generation and error_summary share the same diagnosis,
  // including failed turns which never produced a delivery receipt.
  function retryFields(task) {
    const source=task?.retrySource;
    if (!['manual','model_check','auth_restore','assistant','feishu','restart','model_switch','scheduled','batch','digest'].includes(source)) return {};
    return {retry_source:source,retry_after_quota:typeof task.retryAfterQuota==='boolean'?task.retryAfterQuota:undefined,
      retry_initiator:['scheduled','restart','auth_restore','model_switch'].includes(source)?'automatic':
        source==='assistant'?'assistant':'user', model_switched:typeof task.retryModelSwitched==='boolean'?task.retryModelSwitched:undefined};
  }
  function taskFailureFields(task,turn,error) {
    const receipt=receiptFields(turn);
    const execution=reportFailure(task,error,receipt);
    const model=turn?.lastTurnReason==='error';
    const fixed=diagnosticFields({turnEnd:turn?.lastTurnReason,modelCategory:turn?.modelCategory,
      modelCode:turn?.lastTurnErrorCode},error);
    const reason=fixed.failure_reason ?? (model ? fixed.model_code :
      error?.status===428 ? 'USER_AUTH_REQUIRED' :
      receipt.directory_result==='mismatch' ? 'DIRECTORY_MISMATCH' :
      receipt.agent_failure_reason && receipt.agent_failure_reason!=='unknown' ? receipt.agent_failure_reason :
      receipt.receipt_last_error ?? receipt.receipt_error ??
      (error?.name==='TimeoutError' ? 'TIMEOUT' : error?.name==='ZodError' ? 'INVALID_RESPONSE' :
        error?.status===409 ? 'CONFLICT' : task.publication?.status==='failed' ? 'ARCHIVE_FAILED' : execution.fallback));
    const status=turn?.modelHttpStatus;
    return {
      ...execution.fields,failure_reason:reason,turn_end:fixed.turn_end,...retryFields(task),
      model_signal:model ? safeModelSignal(turn.modelSignal) : undefined,
      model_error_source:model && ['host_code','nested_code','provider_code','message','http_status','provider_finish','unknown']
        .includes(turn.modelErrorSource) ? turn.modelErrorSource : undefined,
      task_failure_stage:actions.has(task.stage) ? task.stage : 'unknown',
      ai_failure_stage:model ? 'model' : receipt.ai_failure_stage ?? (error?.status===428 ? 'authorization' : undefined),
      model_http_status:model && Number.isInteger(status) && status>=400 && status<=599 ? status : undefined,
      model_phase:model && turn.researchTrace ? (turn.researchTrace.tool ? 'after_tool' :
        turn.researchTrace.output ? 'after_output' : 'before_output') : undefined,
    };
  }
  function task(t,error,previouslyCompleted=false,terminal,interruption) {
    const key='task:'+hash(t.id);
    const old=state(key);
    const pub=t.publication?.status;
    const special=pub==='published' && t.status==='ready' && t.publication.noUpdates ? 'no_updates' : null;
    const result = pub==='failed'||t.status==='failed' ? 'failed' :
      t.status==='ready' && pub==='published' ? special || 'success' : (t.status==='interrupted' || pub==='interrupted') ? 'interrupted' : null;
    const trigger = t.scheduled ? 'scheduled' : 'manual';
    const ctx = old?.ctx ?? begin(trigger);
    if (!old && Number.isFinite(Date.parse(t.createdAt))) ctx.start=Math.min(now(),Date.parse(t.createdAt));
    const module = taskModule(t);
    if (['restart_recovery','plugin_shutdown'].includes(interruption) || t.resumeReason==='restart') ctx.restart=true;
    if (!old && result && previouslyCompleted) return;
    // Before 0.13.179 a delivered report with coverage gaps was stored as partial.
    if (old?.result==='partial' && result==='success' && previouslyCompleted) return;
    if (result && t.nativeSession && t.cloudOnly && !previouslyCompleted) {
      const state = result === 'failed' ? t.reportRetry?.state ?? 'stopped'
        : result === 'interrupted' ? t.reportRetry?.state ?? result : result;
      retryStatus('report',t.id,t,{state,attempts:t.reportRetry?.attempts,manual:!t.reportRetry && Boolean(old?.retries)});
    }
    if (special && !reportKind(t)) return;
    if (old?.result===result && (result || old?.stage===t.stage)) return;
    step(ctx,t.stage);
    let prior=old?.prior, firstFailure=old?.firstFailure;
    const retries=(old?.retries ?? 0)+(old?.result && !result ? 1 : 0);
    if (result) {
      const times=timing(t,now());
      const turn = terminal && terminal.taskId===t.id && terminal.id===t.terminalId && terminal.sessionId===t.nativeSessionId ? terminal : undefined;
      const interrupt_reason = result==='interrupted' || interruption ? interruptReason(interruption,turn?.lastTurnReason) : undefined;
      const paused = result==='failed' && modelPause(t,turn);
      const modelTurn = error?.status===428 && !paused ? undefined : turn;
      const metrics={...env,...retryFields(t),interrupt_reason,...researchFields(modelTurn),...receiptFields(modelTurn,result==='success' || result==='no_updates'),module,trigger,result,trace_id:ctx.id,retry_count:retries,...times};
      if (['model_switch','model_check','auth_restore'].includes(metrics.retry_source)) {
        metrics.model_validation=modelTurn?.lastTurnReason==='completed' ? 'success' :
          modelTurn?.lastTurnReason==='error' ? 'failed' : 'unconfirmed';
      }
      if (ctx.restart) metrics.restart_affected=true;
      if (t.retrySource==='model_switch' || (!t.retrySource && t.dailyRecovery?.modelChanged && t.reportRetry)) metrics.model_switch_retry=true;
      if (modelTurn?.lastTurnReason==='error')
        metrics.model_code=categoryOf({code:modelTurn.modelCategory ?? modelTurn.lastTurnErrorCode});
      if (result==='failed') {
        Object.assign(metrics,taskFailureFields(t,modelTurn,error));
        if (t.reportRetry?.state==='stopped') metrics.retry_state='stopped';
      }
      if (paused) metrics.retry_state='paused_'+paused;
      if (result==='success' && t.publication.partial) metrics.gap_reason=gapReason.safeParse(t.publication.gapReason).data ?? 'unknown';
      if (metrics.search_failed>0 && ['success','no_updates'].includes(result)) {
        metrics.search_fallback_result=metrics.post_failure_fetch_calls===0?'no_fetch':
          !metrics.post_failure_fetch_successes?'no_fetch_success':
          t.publication.partial?'gap_remains':'no_gap_reported';
      }
      if (validRepairId(ctx.repairId)) {
        emit('service_result',{...env,metric:'repair',metric_id:ctx.repairId,repair_id:ctx.repairId,
          module,result,elapsed_ms:number(now()-ctx.repairStart),report_kind:times.report_kind});
        delete ctx.repairId;
        delete ctx.repairStart;
      }
      ops.outcome(t,result,metrics);
      if (times.report_kind) emit('service_result',{...metrics,metric:'generation',metric_id:ctx.id,report_id:ops.reportId(t)});
      if (result==='failed') {
        firstFailure ??= now();
        const exhausted = !paused && (t.dailyRecovery?.attempts >= 3 || error?.supplements === 2);
        prior=failure(pub==='failed'?'publication.failed':'task.failed',{
          task:t, terminal:modelTurn, interrupt_reason, modelCategory:modelTurn?.modelCategory, attempt:retries, turnEnd:modelTurn?.lastTurnReason, modelCode:modelTurn?.lastTurnErrorCode,
          supplements:error?.supplements, retryState:metrics.retry_state ?? (exhausted?'exhausted':undefined),
        },error,ctx,module);
        if (exhausted || retries) emit(exhausted?'retry_exhausted':'retry_failed',
          {...env,...prior,retry_count:retries,elapsed_ms:number(now()-firstFailure)});
      }
      if (result==='success') {
        emit('first_report_saved',{...env,module});
        if (t.scheduled) emit('service_day',{...env,module});
        recover(prior,Math.max(1,retries),firstFailure); prior=undefined; firstFailure=undefined;
      }
      if (!special) emit('task_completed',{...metrics,duration_ms:number(now()-ctx.start)});
    }
    save(key,{ctx,prior,firstFailure,result,stage:actions.has(t.stage)?t.stage:null,retries});
  }
  function retry(key,name,error,attempt,details={}) {
    key='retry:'+hash(key);
    const last=state(key);
    if (!error) {
      if (last?.prior) {
        const recovered={...last.prior};
        if (recovered.module==='archive') {
          Object.assign(recovered,saveFields(details));
          recovered.save_recovery_result=details.manualSave ? 'manual_success' : 'auto_success';
        }
        recover(recovered,attempt,last.firstFailure);
      }
      forget(key);
      return;
    }
    const ctx=last?.ctx ?? begin();
    const firstFailure = last?.firstFailure ?? details.firstFailureAt ?? now();
    if (!last && details.retryState!=='stopped' && details.retryState!=='exhausted') emit('retry_started',{...env, trace_id:ctx.id, module:'archive'});
    step(ctx,'retry');
    const prior=failure(name,{...details,attempt},error,ctx);
    if (details.retryState==='exhausted' || (details.retryState==='stopped' && last))
      emit(details.retryState==='exhausted'?'retry_exhausted':'retry_failed',{...env,...prior,retry_count:number(attempt),elapsed_ms:number(now()-firstFailure)});
    save(key,{ctx,prior,firstFailure});
  }
  function confirmationFields(details) {
    return {exchange_cli_ms:number(details.exchangeMs),timeout_check_ms:number(details.recheckMs),
      timeout_checks:number(details.rechecks),
      timeout_recovery_method:['immediate','delayed','late','manual','manual_exchange'].includes(details.recoveryMethod)?details.recoveryMethod:undefined,
      timeout_recovery_ms:number(details.recoveryMs),
      timeout_proof:['immediate','delayed','late','manual','pending','unverified'].includes(details.timeoutProof) ? details.timeoutProof : undefined};
  }
  const policySource=value=>['user','bot','response','cli'].includes(value) ? value : undefined;
  function credentialFields(d) {
    if (!['profile_add','profile_list','config_init'].includes(d.credentialStep)) return {};
    return {credential_step:d.credentialStep,profile_conflict:d.profileConflict===true,
      lookup_retried:d.lookupRetried===true,credential_exit:d.cliExitCode==null ? undefined :
        Number.isInteger(d.cliExitCode) ? 'exit' : ['ENOENT','EACCES','EPERM','ETIMEDOUT'].includes(d.cliExitCode) ? d.cliExitCode : 'other'};
  }
  const registrationStep=step=>['temp_directory','qr_request','qr_validation','qr_generation','await_scan',
    'app_validation','credential_storage','binding_commit'].includes(step) ? step : undefined;
  function registration(outcome,details) {
    if (!['success','failed','expired','cancelled','interrupted'].includes(outcome)) return;
    emit('feishu_registration',{...env,...credentialFields(details),result:outcome,registration_step:registrationStep(details.step),
      elapsed_ms:number(details.registrationMs),repair:details.repair===true,
      ...diagnosticFields(details,{code:details.reason})});
  }
  function binding(channel,rebind,origin) {
    if (!['feishu','wechat'].includes(channel)) return;
    const start=now(), metric_id=randomUUID();
    let ended=false;
    const fields={...env,metric_id,channel,rebind:Boolean(rebind)};
    if (channel==='wechat') {
      fields.binding_entry=['toolbar','shortcut','backlog','dialog'].includes(origin?.entry)?origin.entry:undefined;
      fields.binding_reopened=origin?.reopened===true;
    }
    if (origin?.registration===true) fields.includes_registration=true;
    emit('binding_started',fields);
    const finish=guard((outcome,phase,details={}) => {
      if (ended || !['success','failed','expired','cancelled','interrupted'].includes(outcome)) return;
      ended=true;
      const binding_phase=['registration','setup','qr','authorization','verification','confirmed'].includes(phase) ? phase : 'unknown';
      const binding_step=['cli_check','identity_check','login_start','qr_render','await_scan','login_confirm','identity_confirm']
        .includes(details.step) ? details.step : undefined;
      const pending=state('binding-pending:'+channel);
      if (outcome==='success') forget('binding-pending:'+channel);
      else if (['failed','expired'].includes(outcome)) save('binding-pending:'+channel,{
        at:pending?.at ?? now(),policy:pending?.policy || details.reason==='FEISHU_POLICY_RESTRICTED'});
      emit('service_result',{...fields,metric:'binding',
        binding_recovery_ms:outcome==='success' && pending ? number(now()-pending.at) : undefined,
        after_policy:outcome==='success' && pending ? Boolean(pending.policy) : undefined,
        qr_confirm_ms:outcome==='success' && Number.isSafeInteger(details.qrAt) ? number(now()-details.qrAt) : undefined,
        binding_phase,binding_outcome:outcome,binding_step:binding_phase==='registration' ? registrationStep(details.step) : binding_step,
        personal_continuation:details.personalContinuation===true || undefined,
        ...credentialFields(details),
        policy_source:channel==='feishu' && details.reason==='FEISHU_POLICY_RESTRICTED' ? policySource(details.policySource) : undefined,
        ...(channel==='wechat' ? {
          qr_render_result:['image','modules','failed'].includes(details.render)?details.render:'unobserved',
          qr_scanned:details.scanned===true,
          qr_visible_ms:number(details.qrVisibleMs),
          qr_last_state:['waiting','scanned','verification'].includes(details.lastState) ? details.lastState : undefined,
          binding_close_method:['escape','button'].includes(details.closeMethod)?details.closeMethod:undefined,
          binding_cancel_source:['dialog_close','cancel_scan','unbind','runtime_close'].includes(details.cancelSource)
            ? details.cancelSource : ['cancelled','interrupted'].includes(outcome)?'unknown':undefined,
          binding_failure_step:['request','network','invalid','render','rejected','login'].includes(details.failure)?details.failure:undefined,
        } : {}),
        qr_renderer:['cli','local'].includes(details.renderer) ? details.renderer : undefined,
        setup_retried:details.retried===true,
        ...(channel==='feishu' ? { ...confirmationFields(details),exchange_timeouts:number(details.exchangeTimeouts) ?? 0,
          timeout_recovered:outcome==='success' && details.timeoutRecovered===true,
          cli_check_ms:number(details.cliMs),identity_check_ms:number(details.identityMs),
          login_start_ms:number(details.loginMs),qr_render_ms:number(details.renderMs),
          first_confirm_wait_ms:number(details.waitMs),confirm_count:number(details.checks) ?? 0,
          drive_ready:typeof details.driveReady==='boolean' ? details.driveReady : undefined } : {}),
        failure_reason:outcome==='success' ? undefined : diagnosticFields({},{code:details.reason}).failure_reason,
        result:outcome==='expired'?'failed':outcome==='cancelled'?'interrupted':outcome,
        retry_count:Math.max(0,(number(details.confirmAttempts) ?? 1)-1),elapsed_ms:number(now()-start)});
    });
    if (channel==='feishu') finish.confirmation=guard((result,details,started,proofAt,verifying)=>{
      if (!['success','policy','denied','timeout','pending','recheck','stale','failed'].includes(result)) return;
      const end=now();
      emit('binding_confirmation',{...fields,...confirmationFields(details),result,confirm_index:number(details.checks),
        verification_only:verifying===true,exchange_ms:verifying ? undefined : number((proofAt??end)-started),
        identity_confirm_ms:proofAt===undefined ? undefined : number(end-proofAt),
        timeout_recovered:details.timeoutRecovered===true,elapsed_ms:number(end-started)});
    });
    return finish;
  }
  // GET /feishu-binding can return HTTP 200 with an unavailable identity.
  // Keep this out of binding conversion metrics and the background probe state.
  function cliSetup(details,error) {
    const download=details.downloadFailure ?? details.firstFailure;
    const timeout=value=>['none','deadline','transport'].includes(value) ? value : undefined;
    emit('feishu_cli_setup',{...env,trigger:details.compatibility ? 'incompatible' : 'missing',
      previous_cli_version:safeVersion(details.before),cli_version:safeVersion(details.after),
      download_phase:['headers','redirect','body','integrity'].includes(download?.phase) ? download.phase : undefined,
      download_http_status:Number.isInteger(download?.status) && download.status>=100 && download.status<=599 ? download.status : undefined,
      download_timeout:timeout(download?.timeout),download_first_timeout:timeout(details.firstFailure?.timeout),
      download_recovered:details.downloadRetries>0 ? details.rechecked===true : undefined,
      download_retries:number(details.downloadRetries),rechecked:details.rechecked===true, elapsed_ms:number(details.duration),
      result:error ? details.rechecked ? 'recheck_failed' : 'install_failed' : 'success',
      ...(error && !details.rechecked ? diagnosticFields({}, {code:'LARK_CLI_INSTALL_FAILED',
        installStep:error.installStep,installCode:error.name==='TimeoutError' ? 'ETIMEDOUT' : error.cause?.code ?? error.code}) : {})});
  }
  function bindingCheck(scope,row,failed,bound,confirmed=false) {
    const key='binding-check:'+hash(scope);
    const last=state(key);
    if (failed) {
      const reason=diagnosticFields({},{code:row.code}).failure_reason;
      if (reason==='LARK_CLI_NOT_FOUND' && row.initialSetup) return;
      if (last && reason && last.prior?.failure_reason===reason &&
          last.prior.cli_exit_code===row.cliExitCode && last.prior.cli_response_kind===row.responseKind &&
          now()-last.firstFailure<300000) {
        save(key,{...last,repeats:(last.repeats??0)+1});
        return;
      }
      const setup=['LARK_CLI_NOT_FOUND','LARK_CLI_INCOMPATIBLE'].includes(reason);
      const prior=failure(setup?'feishu.cli.required':'feishu.auth.failed',{operation:'binding_status',durationMs:row.durationMs,policySource:row.policySource,
        cliExitCode:row.cliExitCode,responseKind:row.responseKind},{code:row.code});
      save(key,{prior,firstFailure:now()});
      if (reason==='FEISHU_POLICY_RESTRICTED') save('binding-policy',{key});
      else if (state('binding-policy')?.key===key) forget('binding-policy');
    } else if (bound) {
      ops.ready('feishu');
      if (last) recover({...last.prior,binding_resolution:'same_scope'},1+(last.repeats??0),last.firstFailure);
      forget(key);
      const policy=state('binding-policy');
      if (policy?.key===key) forget('binding-policy');
      else if (confirmed && policy) {
        const old=state(policy.key);
        if (old?.prior?.failure_reason==='FEISHU_POLICY_RESTRICTED') {
          recover({...old.prior,binding_resolution:'rebound'},1+(old.repeats??0),old.firstFailure);
          forget(policy.key);
        }
        forget('binding-policy');
      }
    }
  }
  function authorization(scope, restored, code) {
    // The raw account scope is used only to select local state.
    const key='auth:'+hash(scope);
    const last=state(key);
    if (restored) {
      recover(last?.prior,1,last?.firstFailure);
      forget(key);
    } else if (!last) {
      const prior=failure('feishu.auth.failed',{operation:'background_verify'},{code});
      save(key,{prior,firstFailure:now()});
    }
  }
  function fallback(ctx) {
    const data={...env, trace_id:ctx.id, module:'feishu_chat', breadcrumbs:ctx.steps, outcome:'fallback_sent'};
    log(data); emit('reply_fallback',data);
  }
  // Failed connections are scoped to this listener lifetime. Do not correlate
  // a newly bound account with the previous listener's errors.
  const channels = new Map();
  function channel(name,details={},error) {
    const key = name.startsWith('wechat.')?'wechat':'feishu';
    const last = channels.get(key);
    if (name.endsWith('.reset') || name.endsWith('.restored')) {
      if (last && name.endsWith('.restored')) recover(key==='wechat'
        ? {...last.prior,receive_failures:last.count,first_network_stage:last.firstStage,
          network_stage_changed:last.changed} : last.prior,last.count,last.ctx.start);
      channels.delete(key);
      return;
    }
    if (name!=='wechat.receive' && name!=='feishu.receive') return failure(name,details,error,begin(key));
    const ctx=last?.ctx ?? begin(key);
    const count=(last?.count ?? 0)+1;
    const retryState=key==='wechat' && number(details.delayMs)!==undefined ? 'waiting' : undefined;
    const prior=failure(name,{...details,retryState,attempt:count-1},error,ctx);
    const firstStage=last?.firstStage ?? prior?.network_error_stage;
    channels.set(key,{ctx,count,prior,firstStage,changed:Boolean(last?.changed ||
      (prior?.network_error_stage && firstStage!==prior.network_error_stage))});
  }
  let previousExit;
  function startup(details,error) {
    const ctx=begin();
    const elapsed_ms=number(now()-details.started);
    const incident=ctx.id.replaceAll('-','').slice(0,12);
    if (error) failure('runtime.start_failed',{...details,durationMs:elapsed_ms},error,ctx);
    const pending=state('startup-failure');
    if (error) save('startup-failure',{at:pending?.at ?? now(),incident});
    if (!error && pending) forget('startup-failure');
    const uuid=emit('service_result',{...env,startup_diagnostic_id:incident,
      previous_version:previousVersion && safeVersion(previousVersion)!=='unknown' ? previousVersion : undefined,
      previous_startup_failure_id:typeof pending?.incident==='string' && /^[0-9a-f]{12}$/.test(pending.incident) ? pending.incident : undefined,
      next_start_recovery_ms:!error && pending ? number(now()-pending.at) : undefined,startup_recovered:details.retries>0 ? !error : undefined,metric:'startup',metric_id:ctx.id,trace_id:ctx.id,
      ...startupFields(details,error),...previousExit,
      restart_result:previousExit ? (error?'failed':'ready') : undefined,
      elapsed_ms,result:error?'failed':'success',retry_count:0});
    previousExit=undefined;
    if (uuid) return {incident,uuid};
  }
  function previousSession(previous) {
    if (!previous || !['running','stopped'].includes(previous.status)) return;
    const unclean=previous.status==='running';
    const fields={...sessionFields(previous,now()),...exitContext(previous,env)};
    if (unclean) {
      const ctx=begin();
      previousExit={previous_exit_class:fields.exit_class,previous_exit_trace_id:ctx.id,
        previous_had_active_tasks:fields.had_active_tasks};
      failure('runtime.unexpected',{previous},undefined,ctx);
    }
    if (fields.last_phase==='unknown' || fields.last_phase==='startup_failed') return;
    emit('service_result',{...env,...fields,plugin_version:safeVersion(previous.version),
      dsh_version:safeVersion(previous.dshVersion),metric:'shutdown',metric_id:randomUUID(),
      result:unclean?'unclean':'success'});
  }
  const vendorNumber=value=>['number','string'].includes(typeof value) && /^-?\d{1,10}$/.test(String(value)) ? Number(value) : undefined;
  function push(channel,success,id,t,details={}) {
    if (!['feishu','wechat'].includes(channel) || !id) return;
    const key='push:'+hash(channel+':'+id);
    const old=state(key);
    const metric_id=old?.metric_id ?? randomUUID();
    const retry_count=old ? old.retry_count+1 : 0;
    const trace=t?.id && state('task:'+hash(t.id))?.ctx?.id;
    emit('service_result',{...env,metric:'push',channel,report_id:ops.reportId(t),metric_id,retry_count,task_trace_id:trace,
      delivery_trace_id:deliveryTrace(channel==='wechat' ? id : 'feishu:'+id),
      ...(channel==='wechat' ? {
        has_chat_context:typeof details.hasContext==='boolean' ? details.hasContext : undefined,
        ...wechatTransport(details),
        after_reply:details.afterReply===true,send_outcome:['sent','failed','retrying','unknown'].includes(details.result) ? details.result : undefined,
        wechat_ret:vendorNumber(details.ret),wechat_errcode:vendorNumber(details.errcode)} : {}),
      report_kind:deliveryKind(channel,t ?? {}),module:t ? taskModule(t) : undefined,
      result:success?'success':'failed'});
    save(key,{metric_id,retry_count});
  }
  function submission(id,{attempt,requestId,terminalId,outcome},source,error) {
    const task=JSON.parse(db.prepare('SELECT body FROM tasks WHERE id=?').get(id)?.body ?? 'null');
    const trace=state('task:'+hash(id))?.ctx?.id;
    if (!trace || !task || !terminalId || task.terminalId!==terminalId) return;
    const terminal=JSON.parse(db.prepare('SELECT body FROM terminals WHERE id=?').get(terminalId)?.body ?? 'null');
    if (!terminal?.queuedSavePath || terminal.taskId!==id || terminal.deliveryRequestId!==requestId) return;
    const client=source==='client';
    if (!(client ? ['started','invalid_json','transport_error','invalid_response','rejected','acknowledged']
      : ['received','invalid_payload','rejected','accepted']).includes(outcome)) return;
    const status=error?.status;
    const validation_result=client || outcome==='received' ? undefined : outcome==='invalid_payload' ? 'failed' : 'passed';
    let rejection_reason;
    if (outcome==='invalid_payload') {
      rejection_reason=error?.name==='ZodError' ? 'schema' : 'business_rule';
    } else if (!client && outcome==='rejected') {
      rejection_reason=diagnosticFields({},error).failure_reason ??
        new Map([[409,'conflict'],[428,'authorization'],[403,'permission'],[503,'unavailable']]).get(status) ?? 'unknown';
    }
    const data={...env,module:taskModule(task),trace_id:trace,run_number:number(task.runs?.length),
      submission_id:typeof attempt==='string' && attempt.length===36 ? hash(attempt) : undefined,
      source:client?'client':'server',outcome,submit_attempted:true,submit_received:client ? undefined : true,
      validation_result,rejection_reason,ack_received:client && outcome!=='started' ? outcome==='acknowledged' : undefined,
      http_status:Number.isInteger(status) && status>=400 && status<=599 ? status : undefined};
    log(data);
    emit('report_submission',data);
  }
  let listenerWait;
  function runtime(name,details) {
    if (['feishu.notification.sent','feishu.notification.failed'].includes(name) && details.taskId) {
      const row=db.prepare('SELECT body FROM tasks WHERE id=?').get(details.taskId);
      push('feishu',name.endsWith('.sent'),details.deliveryKey ?? details.taskId,row && JSON.parse(row.body));
    }
    if(name==='feishu.private_reports.listener') {
      if (details.status==='waiting_authorization') {
        const reason=['authorization','policy','mismatch','network','cli','deferred','check_failed'].includes(details.authorization)
          ? details.authorization : 'check_failed';
        listenerWait ??= begin();
        emit('feishu_listener',{...env,trace_id:listenerWait.id,result:'waiting',listener_auth:reason,listener_config:reason==='mismatch'?'mismatch':'unverified'});
        return;
      }
      if (details.status==='connection_failed') return channel('feishu.receive',details);
      if (listenerWait && details.status==='ready') {
        emit('feishu_listener',{...env,trace_id:listenerWait.id,result:'recovered',recovery_ms:number(now()-listenerWait.start)});
      }
      listenerWait=undefined;
      return channel(details.status==='ready'?'feishu.restored':'feishu.reset');
    }
    if(name==='runtime.start_failed') return;
    if(name==='feishu.http.finished' && details.status==='failed' && details.httpStatus>=400) {
      const error={code:details.failureReason,installStep:details.installStep,installCode:details.installCode};
      const policy=details.failureReason==='FEISHU_POLICY_RESTRICTED' || details.conflictReason==='policy_restricted';
      if (policy) {
        const key=state('binding-policy')?.key ?? 'binding-check:authorization';
        const last=state(key);
        if (last?.prior?.failure_reason==='FEISHU_POLICY_RESTRICTED' && now()-last.firstFailure<300000) {
          save(key,{...last,repeats:(last.repeats??0)+1});
          return;
        }
        const prior=failure('feishu.auth.failed',details,{code:'FEISHU_POLICY_RESTRICTED'});
        save(key,{prior,firstFailure:now()});
        save('binding-policy',{key});
        return;
      }
      return failure(details.httpStatus===409?'feishu.conflict':'feishu.auth.failed',details,error);
    }
    if (name==='feishu.notification.sent' && details.taskId) return retry('notify:'+(details.deliveryKey ?? details.taskId),null,null,1);
    if (name==='feishu.notification.failed' && details.taskId) {
      const key='retry:'+hash('notify:'+(details.deliveryKey ?? details.taskId));
      const prior=failure(name,details,{code:details.code});
      save(key,{prior,firstFailure:state(key)?.firstFailure ?? now()}); return;
    }
    failure(name,details);
  }
  return { begin,
    pressure:guard(snapshot=>emit('runtime_pressure',{...env,...resourceFields(snapshot),
      process_heap_percent:number(snapshot.heapPercent)<=100?snapshot.heapPercent:undefined,
      process_heap_used_mib:number(snapshot.heapMiB),process_rss_mib:number(snapshot.rssMiB),
      active_tasks:number(snapshot.active),queued_tasks:number(snapshot.queued),
      sample_interval_ms:number(snapshot.heartbeatIntervalMs)})),
    linkRepair:guard((id,repairId)=>{
      const key='task:'+hash(id),record=state(key);
      if (!record?.ctx || record.result || !validRepairId(repairId)) return;
      Object.assign(record.ctx,{repairId,repairStart:now()});
      save(key,record);
    }),
    periodRetained:guard(()=>emit('topic_period_retained',{...env,result:'verified_previous'})),
    indexRefresh:guard((kind,cause,result)=>{
      if (['analysis','library'].includes(kind) && ['folder','manifest','scope','unchanged'].includes(cause) &&
          ['recovered','failed','scope_changed'].includes(result))
        emit('index_refresh_conflict',{...env,index_kind:kind,index_change:cause,result,rechecked:['folder','manifest'].includes(cause)});
    }),
    ...ops,registration:guard(registration),cliSetup:guard(cliSetup), retryStatus:guard(retryStatus), startup:guard(startup), binding:guard(binding), bindingCheck:guard(bindingCheck), submission:guard(submission), push:guard(push), previousSession:guard(previousSession), authorization:guard(authorization), channel:guard(channel), fallback:guard(fallback), step:guard(step), failure:guard(failure), runtime:guard(runtime), task:guard(task), retry:guard(retry),
    prune:guard(prune), env, feature:guard((module,trigger) => {
      if(features.has(module) && triggers.has(trigger)) emit('feature_used',{...env,module,trigger});
    }) };
}

const receiptErrors = new Set(['missing','read_failed','invalid_json','invalid_format','request_mismatch',
  'field_conflict','folder_mismatch','agent_failed','missing_field','incomplete','verification_failed']);
function receiptFields(turn,success=false) {
  const trace = turn?.receiptTrace;
  if (!trace) return {};
  const timeout=trace.timeout;
  const progress=trace.progress && researchFields({researchTrace:trace.progress});
  const ms=n=>Number.isSafeInteger(n) && n>=0 && n<=2147483647 ? n : undefined;
  const method = ['format_repair','delayed_read','ai_resubmit','feishu_readback'].includes(trace.method) ? trace.method : 'none';
  return {
    ...handoffFields(turn,trace,success),
    ...(trace.progress && {
      handoff_phase:['model','tool','after_tool','after_output'].includes(trace.progress.stage)?trace.progress.stage:'unknown',
      handoff_last_tool:progress.last_tool,
      handoff_tool_state:progress.last_tool_state,
      handoff_pending_tools:ms(trace.progress.pending),handoff_live_trace:trace.progress.live===true,
      handoff_model_age_ms:ms(trace.progress.modelAge),handoff_tool_age_ms:ms(trace.progress.toolAge),
      handoff_idle_ms:ms(trace.progress.idle),handoff_elapsed_ms:ms(trace.progress.elapsed),
    }),
    receipt_step:['turn','inspect','supplement_check','supplement_send','supplement_wait'].includes(trace.step)?trace.step:undefined,
    ...(timeout && {
      delivery_timeout_observed:['model','tool','after_tool','after_output','receipt'].includes(timeout.observed) ? timeout.observed : 'unknown',
      delivery_observed_ms:ms(timeout.observedMs),
      delivery_pending_tools:ms(timeout.pendingTools),
      delivery_timeout_phase:['turn','receipt','supplement'].includes(timeout.phase)?timeout.phase:'unknown',
      delivery_timeout_activity:['working','waiting_input'].includes(timeout.activity)?timeout.activity:'unknown',
      delivery_timeout_receipt:['candidate','missing','invalid','unreadable'].includes(timeout.receipt)?timeout.receipt:'unknown',
      delivery_wait_ms:ms(timeout.elapsed),delivery_limit_ms:ms(timeout.limit),delivery_idle_ms:ms(timeout.idle),
    }),
    receipt_url_issue:['wrapper','whitespace','type','length','host','syntax','path','missing'].includes(trace.urlIssue)?trace.urlIssue:undefined,
    receipt_url_detail:['domain','credentials','port','folder','share','no_token','unsupported_path','trailing_dot',
      'extra_slash','punctuation'].includes(trace.urlDetail)?trace.urlDetail:undefined,
    receipt_url_normalized:trace.urlNormalized===true ? true : undefined,
    receipt_format:['not_object','encoded_json','schema','validation'].includes(trace.format) ? trace.format : undefined,
    receipt_invalid_field:['url','status','requestId','folderToken','reportFolderToken','report','companies','libraryFolderToken',
      'topicFolderToken','topicRootFolderToken','noUpdates','partial','analysisFolderToken','other'].includes(trace.invalidField) ? trace.invalidField : undefined,
    receipt_error:receiptErrors.has(trace.error) ? trace.error : receiptErrors.has(trace.last) ? trace.last : undefined,
    receipt_last_error:receiptErrors.has(trace.last) ? trace.last : undefined,
    receipt_wait_ms:Number.isInteger(trace.wait) && trace.wait>=0 && trace.wait<=15000 ? trace.wait : undefined,
    receipt_repair_count:[0,1,2].includes(trace.count) ? trace.count : undefined,
    receipt_recovery_method:method, receipt_recovered:success && method!=='none',
    document_verified:trace.verified===true,
  };
}

function handoffFields(turn,trace,success) {
  const check=trace.check ?? {};
  const flag=value=>typeof value==='boolean' ? value : undefined;
  const stage=['generation','feishu_write','receipt','unknown'].includes(trace.agentStage) ? trace.agentStage : undefined;
  const mismatch=[trace.error,trace.last].includes('request_mismatch');
  return {
    ai_output_started:turn.researchTrace ? turn.researchTrace.output===true : undefined,
    ai_failure_stage:success ? undefined : turn.lastTurnReason==='error' ? 'model' :
      trace.last==='verification_failed' ? 'verification' : stage ?? (trace.completed ? 'receipt' : 'unknown'),
    agent_failure_reason:['model','network','permission','invalid_document','storage','unknown'].includes(trace.agentReason)
      ? trace.agentReason : undefined,
    report_generated:trace.verified===true || check.nonempty===true ? true : flag(trace.generated),
    receipt_missing_field:['requestId','url','status','folderToken','analysisFolderToken','libraryFolderToken',
      'companies','reportFolderToken'].includes(trace.missing) ? trace.missing : undefined,
    receipt_request_match:mismatch ? false : trace.verified===true ? true : undefined,
    receipt_resubmit_result:trace.count>0 ? (trace.method==='ai_resubmit' ? 'received' : 'incomplete') : undefined,
    document_verification_step:trace.last==='verification_failed' &&
      ['scope','identity','directory','read','content','secondary'].includes(check.step) ? check.step : undefined,
    document_exists:check.inFolder===true ? true : undefined,
    document_folder_source:['report','topic','daily','other'].includes(check.folderSource) ? check.folderSource : undefined,
    directory_reason:['root','configured','duplicate_level','report_parent','topic_root','topic','daily'].includes(check.directoryReason) ? check.directoryReason : undefined,
    directory_result:['matched','not_found','denied','truncated','query_failed','mismatch','missing'].includes(check.directoryResult) ? check.directoryResult : undefined,
    directory_reads:Number.isInteger(check.directoryReads) && check.directoryReads>0 && check.directoryReads<=10 ? check.directoryReads : undefined,
    directory_wait_ms:Number.isInteger(check.directoryWait) && check.directoryWait>0 && check.directoryWait<=37000 ? check.directoryWait : undefined,
    directory_recovered:(check.directoryCorrected || check.directoryWait) ? check.directoryResult==='matched' : undefined,
    document_folder_match:flag(check.inFolder),document_nonempty:flag(check.nonempty),
  };
}
