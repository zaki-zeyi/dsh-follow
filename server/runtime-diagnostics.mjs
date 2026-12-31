import { uptime } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';

const steps = new Set(('lock listen database settings host_session service workspace feishu_chat wechat_chat ' +
  'model_catalog wechat_binding pin_sessions recovery schedules routes listener ready').split(' '));
const codes = new Set(('ENOENT EPERM EACCES EBUSY EAGAIN EADDRINUSE ENOSPC EMFILE EIO EEXIST ECONNRESET ECONNREFUSED ' +
  'ETIMEDOUT ERR_SQLITE_ERROR ERR_MODULE_NOT_FOUND MODULE_NOT_FOUND ERR_INVALID_ARG_TYPE ERR_REQUIRE_ESM ' +
  'ERR_DLOPEN_FAILED ABORT_ERR ENOTDIR EISDIR EROFS EINVAL SQLITE_BUSY SQLITE_LOCKED ERR_ACCESS_DENIED ERR_INVALID_ARG_VALUE ERR_REQUIRE_ASYNC_MODULE ERR_SERVER_ALREADY_LISTEN EADDRNOTAVAIL gateway/internal ELOOP ENAMETOOLONG ENODEV ENXIO EFTYPE UNKNOWN ECANCELED ERR_FS_EISDIR ERR_FS_FILE_TOO_LARGE ERR_INVALID_FILE_URL_PATH ENVIRONMENT_UNKNOWN ENVIRONMENT_RESOURCES_INVALID WORKSPACE_SESSION_OWNED workspace/path-mismatch workspace/not-found workspace/not-ready registry/not-ready workspace/unsupported ERR_NOT_READY EPIPE ERR_IPC_CHANNEL_CLOSED ENFILE ENOMEM').split(' '));

const workspaceSteps = new Set(['registry','directory','register','validate','rename','persist','attach','load_sessions']);
const workspaceKinds = new Set(['not_ready','missing','busy','permission','path','storage','timeout','unsupported','aborted','invalid_data','invalid_argument','unavailable','resource_limit','inconsistent','unknown']);

const workspaceResponses = new Set(['plain_error','typed_error','opaque','status','known_code','other_code']);
const workspaceDecisions = new Set(['retry_plain','retry_transient','attempt_limit','not_transient','unknown_code','host_status','unsafe_step','plain_retry_used','registry_missing','lookup_only']);
function rejectionType(error) {
  const code=error?.code ?? error?.cause?.code;
  if (code) return codes.has(code)?'known_code':'other_code';
  if (error?.status || error?.cause?.status) return 'status';
  return error?.name==='Error'?'plain_error':error?.name?'typed_error':'opaque';
}

function workspaceKind(error) {
  const code = error?.code ?? error?.cause?.code;
  // DSH can reject create() with a plain Error before the registry starts.
  // Match fixed host signatures locally; paths and session IDs stay local.
  const message=typeof error?.message==='string' ? error.message : '';
  if (message==='workspace registry is not started yet') return 'not_ready';
  if (message.startsWith('workspace domain is inconsistent:') ||
      message.startsWith('workspace registry order references missing workspace')) return 'inconsistent';
  if (message.startsWith('cannot create a workspace at ') && message.endsWith('path is not a directory')) return 'path';
  if (['ABORT_ERR','ERR_CANCELED'].includes(code) || error?.name==='AbortError') return 'aborted';
  if (['EMFILE','ENFILE','ENOMEM'].includes(code)) return 'resource_limit';
  if (['ERR_INVALID_ARG_TYPE','ERR_INVALID_ARG_VALUE'].includes(code) || error?.name==='TypeError') return 'invalid_argument';
  if (['SyntaxError','ZodError'].includes(error?.name)) return 'invalid_data';
  if (['ECONNRESET','ECONNREFUSED','EPIPE','ERR_IPC_CHANNEL_CLOSED'].includes(code)) return 'unavailable';
  if (['workspace/not-ready','registry/not-ready','ERR_NOT_READY'].includes(code)) return 'not_ready';
  if (code==='workspace/path-mismatch' || code==='WORKSPACE_SESSION_OWNED') return 'inconsistent';
  if (code==='ENVIRONMENT_UNKNOWN') return 'not_ready';
  if (['ENVIRONMENT_RESOURCES_INVALID','ELOOP','ENAMETOOLONG','ENODEV','ENXIO','ERR_INVALID_FILE_URL_PATH'].includes(code)) return 'path';
  if (code==='workspace/not-found') return 'missing';
  if (code==='workspace/unsupported') return 'unsupported';
  if (['EBUSY','EAGAIN'].includes(code) || (code==='ERR_SQLITE_ERROR' && [5,6].includes(error.errcode & 255))) return 'busy';
  if (['EPERM','EACCES','EROFS','ERR_ACCESS_DENIED'].includes(code)) return 'permission';
  if (['ENOTDIR','EISDIR','ENOENT','EEXIST','EINVAL'].includes(code)) return 'path';
  if (['ERR_SQLITE_ERROR','ENOSPC','EIO'].includes(code)) return 'storage';
  if (code==='ETIMEDOUT' || error?.name==='TimeoutError') return 'timeout';
  if ([502,503,504].includes(error?.status ?? error?.cause?.status)) return 'unavailable';
  return 'unknown';
}

// Registration reuses the canonical workspace path. A retry never creates a host session.
export async function prepareWorkspace(sessions,startup) {
  const started=Date.now();
  let lookupError;
  for (let attempt=0;;attempt++) {
    const probe=lookupError ? {lookupOnly:true,originalError:lookupError} : {};
    try {
      const workspace=await sessions.reconcileWorkspace(probe);
      if (attempt) startup.workspaceRecovered=true;
      startup.unboundSessions=probe.unbound;
      if (probe.unbound) {
        startup.workspaceStep=probe.failureStep;
        startup.workspaceError=workspaceKind(probe.attachError);
      }
      return workspace;
    } catch (error) {
      if (lookupError && error===lookupError) throw error;
      const kind=workspaceKind(error);
      startup.workspaceStep=probe.step;
      startup.workspaceError=kind;
      startup.workspaceHostStatus=error?.status ?? error?.cause?.status;
      startup.workspaceHostCode=error?.code ?? error?.cause?.code;
      startup.workspaceSyscall=error?.syscall ?? error?.cause?.syscall;
      startup.workspaceCause=error?.cause?.code;
      // A reload can make the original registration visible just after
      // create rejected. A status-less unknown code permits one read, no write.
      if (!attempt && probe.step==='register' && probe.lookup && probe.lookup!=='no_id' &&
          kind==='unknown' && !startup.workspaceHostStatus && rejectionType(error)==='other_code') {
        lookupError=error;
        startup.workspaceRejection='other_code';
        startup.workspaceRetryDecision='lookup_only';
        startup.retries++;
        startup.workspaceRetries=1;
        await wait(200);
        continue;
      }
      // A plain rejection during host startup may race registry initialization.
      // Only recheck an unclassified, status-less create once. Reconciliation reuses the canonical path.
      const retryUnknown = probe.step==='register' && kind==='unknown' && !startup.workspaceHostStatus &&
        !startup.workspaceHostCode && attempt===0 && error?.name==='Error' && probe.registryReady===true;
      const transient = retryUnknown || kind==='busy' ||
        (['registry','register','rename'].includes(probe.step) && ['not_ready','missing','timeout','unavailable'].includes(kind));
      startup.workspaceRejection=rejectionType(error);
      if (startup.workspaceRetryDecision==='lookup_only') throw error;
      startup.workspaceRetryDecision=attempt>=2 ? 'attempt_limit' : retryUnknown ? 'retry_plain' :
        transient ? 'retry_transient' : probe.step!=='register' ? 'unsafe_step' :
        !probe.registryReady ? 'registry_missing' : startup.workspaceHostStatus ? 'host_status' :
        startup.workspaceRejection==='other_code' ? 'unknown_code' :
        attempt && startup.workspaceRejection==='plain_error' && kind==='unknown' ? 'plain_retry_used' : 'not_transient';
      if (!transient || attempt>=2) throw error;
      startup.retries++;
      startup.workspaceRetries=attempt+1;
      await wait(attempt ? 600 : 150);
    } finally {
      startup.workspaceMs=Date.now()-started;
      startup.registryReady=probe.registryReady;
      startup.registrationPresent=probe.registrationPresent;
      startup.workspaceLookup ??= probe.lookup;
      if (probe.lookupOnly) startup.workspaceRecheck=probe.lookup;
      startup.workspacePathSource=probe.pathSource;
      if (probe.registerResult) {
        startup.registerResult=probe.registerResult;
        if (probe.registerMs!=null) startup.registerMs=probe.registerMs;
      }
    }
  }
}

export function startupFields(details,error) {
  const lookup=value=>['matched','id_mismatch','path_mismatch','saved_path_mismatch','unavailable','missing','no_id'].includes(value)?value:undefined;
  const raw=details.workspaceHostCode;
  const family = typeof raw!=='string' ? undefined : codes.has(raw) ? 'known' :
    /^WORKSPACE_|^workspace\//.test(raw)?'workspace':/^ENVIRONMENT_|^environment\//.test(raw)?'environment':
    /^ERR_/.test(raw)?'node':/^E[A-Z]{2,20}$/.test(raw)?'system':'other';
  const code=[error?.code,error?.cause?.code].find(x=>codes.has(x));
  const duration=n=>Number.isSafeInteger(n) && n>=0 && n<=2147483647 ? n : undefined;
  return {
    ...Object.fromEntries(['feishu','wechat'].flatMap(key=>{
      const init=details[key+'Chat'];
      if (!init) return [];
      return [
        [key+'_chat_init',['ready','failed','degraded'].includes(init.result)?init.result:undefined],
        [key+'_chat_step',['log_exclusion','admission','preset','live_agents'].includes(init.step)?init.step:undefined],
        [key+'_chat_retried',init.retried===true],
        [key+'_chat_error',init.error ? ['TypeError','RangeError','TimeoutError','AbortError'].includes(init.error)?init.error:'other':undefined],
        [key+'_chat_code',codes.has(init.code)?init.code:undefined],
      ];
    })),
    startup_source:['plugin','panel_retry'].includes(details.source)?details.source:undefined,
    startup_isolated:error && ['plugin','panel_retry'].includes(details.source)?true:undefined,
    workspace_lookup:lookup(details.workspaceLookup),
    workspace_recheck:lookup(details.workspaceRecheck),
    workspace_host_code_family:family,
    workspace_syscall:['realpath','mkdir','stat','lstat','readlink','open','read','write','rename','scandir','unlink','access'].includes(details.workspaceSyscall) ? details.workspaceSyscall : undefined,
    workspace_cause_code:codes.has(details.workspaceCause)?details.workspaceCause:undefined,
    workspace_path_source:['environment','path'].includes(details.workspacePathSource)?details.workspacePathSource:undefined,
    registry_api_available:typeof details.registryReady==='boolean' ? details.registryReady : undefined,
    registration_present:typeof details.registrationPresent==='boolean' ? details.registrationPresent : undefined,
    workspace_elapsed_ms:duration(details.workspaceMs),
    workspace_register_ms:duration(details.registerMs),
    workspace_rejection:workspaceResponses.has(details.workspaceRejection)?details.workspaceRejection:undefined,
    workspace_retry_decision:workspaceDecisions.has(details.workspaceRetryDecision)?details.workspaceRetryDecision:undefined,
    workspace_register_result:['registered','reused','missing_id','empty','rejected'].includes(details.registerResult) ? details.registerResult : undefined,
    workspace_host_status:Number.isInteger(details.workspaceHostStatus) && details.workspaceHostStatus>=400 &&
      details.workspaceHostStatus<=599 ? details.workspaceHostStatus : undefined,
    workspace_host_code:codes.has(details.workspaceHostCode) ? details.workspaceHostCode : undefined,
    workspace_step:workspaceSteps.has(details.workspaceStep) ? details.workspaceStep : undefined,
    workspace_error_kind:workspaceKinds.has(details.workspaceError) ? details.workspaceError : undefined,
    workspace_retries:[1,2].includes(details.workspaceRetries) ? details.workspaceRetries : undefined,
    workspace_recovered:details.workspaceRetries || details.workspaceRecheck ? details.workspaceRecovered===true : undefined,
    workspace_unbound_sessions:Number.isSafeInteger(details.unboundSessions) ? details.unboundSessions : undefined,
    startup_step:steps.has(details.step) ? details.step : 'unknown',
    startup_error_kind:error ? (['TypeError','SyntaxError','TimeoutError','RangeError','ServiceError','AggregateError'].includes(error.name) ? error.name : 'other') : undefined,
    startup_code:code ?? (error ? 'unknown' : undefined),
    sqlite_code:code==='ERR_SQLITE_ERROR' && Number.isInteger(error?.errcode) && error.errcode>=0 && error.errcode<=65535 ? error.errcode : undefined,
    startup_retries:Number.isInteger(details.retries) && details.retries>=0 && details.retries<=10 ? details.retries : undefined,
  };
}

// Use only for idempotent initialization. Never replay task, login or notification dispatch.
export async function retryBusy(operation, startup) {
  for (let attempt=0;;attempt++) {
    try { return await operation(); }
    catch (error) {
      const busy = ['EBUSY','EAGAIN'].includes(error?.code) ||
        (error?.code==='ERR_SQLITE_ERROR' && [5,6].includes(error.errcode & 255));
      if (!busy || attempt>=2) throw error;
      startup.retries++;
      await wait(attempt ? 400 : 100);
    }
  }
}

export function resourceFields(snapshot) {
  const count=n=>Number.isSafeInteger(n) && n>=0 && n<=2147483647 ? n : undefined;
  const delta=base=>count(snapshot.heapMiB)!=null && count(base)!=null ? snapshot.heapMiB-base : undefined;
  return {
    process_heap_delta_mib:delta(snapshot.initialHeapMiB),
    process_heap_interval_delta_mib:delta(snapshot.previousHeapMiB),
    process_timer_count:count(snapshot.processTimers),process_listener_count:count(snapshot.processListeners),
    indexed_session_count:count(snapshot.indexedSessions),delivery_timer_count:count(snapshot.deliveryTimers),
    turn_waiter_count:count(snapshot.turnWaiters),turn_trace_count:count(snapshot.turnTraces),
    delivery_poll_count:count(snapshot.pollChecks),delivery_poll_max_ms:count(snapshot.pollMaxMs),
  };
}

export function exitContext(previous,env) {
  const known = value=>typeof value==='string' && value!=='unknown' && /^v?\d+\.\d+\.\d+/.test(value);
  const plugin_changed=known(previous.version) && known(env.plugin_version) ? previous.version!==env.plugin_version : undefined;
  const host_changed=known(previous.dshVersion) && known(env.dsh_version) ? previous.dshVersion!==env.dsh_version : undefined;
  const same_process=Number.isFinite(previous.processStart) && Number.isSafeInteger(previous.pid)
    ? previous.pid===process.pid && Math.abs(previous.processStart-(Date.now()-process.uptime()*1000))<2000 : undefined;
  const exit_context=previous.phase==='stopped' ? 'clean' : previous.phase==='closing' ? 'during_close' :
    previous.phase==='starting' ? 'during_start' : plugin_changed ? 'plugin_changed' :
    host_changed ? 'host_changed' : same_process===false ? 'new_process' : same_process ? 'same_process' : 'unknown';
  // Falling system uptime is evidence of a reboot *between observations*.
  // A missing stop alone cannot distinguish power loss, a kill or a crash.
  const system_uptime_reset=Number.isSafeInteger(previous.systemUptime) && previous.systemUptime>=0
    ? uptime()+2 < previous.systemUptime : undefined;
  const exit_evidence=previous.phase==='stopped' ? 'clean' :
    ['exception','rejection'].includes(previous.uncaught) ? 'uncaught' :
    previous.exitCode===0 ? 'exit_zero' :
    Number.isInteger(previous.exitCode) && previous.exitCode>0 && previous.exitCode<=255 ? 'exit_nonzero' :
    previous.closeRequested===true ? 'close_requested' :
    system_uptime_reset ? 'uptime_reset' : same_process===true ? 'same_process' :
    same_process===false ? 'process_changed' : 'unconfirmed';
  const exit_class=({clean:'clean',uncaught:'uncaught_error',exit_zero:'exit_without_stop',
    exit_nonzero:'nonzero_exit',close_requested:'closing_interrupted',uptime_reset:'restart_observed',
    same_process:'instance_replaced',process_changed:'process_changed'})[exit_evidence] ?? 'unknown';
  const exit_origin=['host_dispose','interrupt','terminate','runtime'].includes(previous.closeSource) ? previous.closeSource :
    exit_evidence==='uncaught' ? 'uncaught' : exit_evidence==='exit_nonzero' ? 'process_error' :
    exit_evidence==='exit_zero' ? 'process_normal' : 'unknown';
  const memory=value=>Number.isSafeInteger(value) && value>=0 && value<=1048576 ? value : undefined;
  return {...resourceFields(previous),exit_context,exit_evidence,exit_class,exit_origin,
    uncaught_type:['TypeError','RangeError','SyntaxError','ReferenceError','TimeoutError','AggregateError','other'].includes(previous.errorType)?previous.errorType:undefined,
    process_rss_delta_mib:memory(previous.rssMiB)!=null && memory(previous.initialRssMiB)!=null
      ? previous.rssMiB-previous.initialRssMiB : undefined,
    process_rss_mib:memory(previous.rssMiB),process_heap_used_mib:memory(previous.heapMiB),
    process_peak_rss_mib:memory(previous.peakRssMiB),
    process_heap_percent:memory(previous.heapPercent)<=100 ? previous.heapPercent : undefined,
    last_heartbeat_interval_ms:Number.isSafeInteger(previous.heartbeatIntervalMs) && previous.heartbeatIntervalMs>=0 &&
      previous.heartbeatIntervalMs<=2147483647 ? previous.heartbeatIntervalMs : undefined,
    snapshot_source:Number.isSafeInteger(previous.exitAt) ? 'process' : previous.phase==='closing' ? 'closing' : 'heartbeat',
    had_active_tasks:Number.isSafeInteger(previous.active) ? previous.active>0 : undefined,
    last_completed_stage:['research','publish'].includes(previous.lastCompleted) ? previous.lastCompleted :
      previous.phase==='ready' ? 'startup' : undefined,
    close_source:['host_dispose','interrupt','terminate','runtime'].includes(previous.closeSource) ? previous.closeSource : undefined,
    system_uptime_reset,plugin_changed,host_changed,same_process,
    shutdown_requested:typeof previous.closeRequested==='boolean' ? previous.closeRequested : undefined,
    process_exit_code:Number.isInteger(previous.exitCode) && previous.exitCode>=0 && previous.exitCode<=255 ? previous.exitCode : undefined,
    uncaught_kind:['exception','rejection'].includes(previous.uncaught) ? previous.uncaught : undefined,
    active_stage:['research','dispatch','publish','agent_delivery','saving'].includes(previous.activeStage) ? previous.activeStage : undefined};
}
