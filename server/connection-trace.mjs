import { frames } from './diagnostic-stack.mjs';
import { getHeapStatistics } from 'node:v8';
import { uptime } from 'node:os';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const storage = new AsyncLocalStorage(), contexts = new Map();
const instanceId = randomUUID();
let pluginVersion = 'unknown';
try { pluginVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version; } catch {}
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export const traceActions = ['bind','replace','rebind','repair','inspect'];
export function traceContext() { return storage.getStore(); }
export function traceFor(id, attempt = 1, action = 'inspect') {
  const traceId = uuid.test(id ?? '') ? id : randomUUID();
  const count = Number.isInteger(Number(attempt)) && Number(attempt) >= 1 && Number(attempt) <= 1000 ? Number(attempt) : 1;
  const key = `${traceId}:${count}`;
  let context = contexts.get(key);
  if (!context) {
    if (contexts.size >= 256) contexts.delete(contexts.keys().next().value);
    context = { traceId, attempt: count, action: traceActions.includes(action) ? action : 'inspect', step: 0 };
    contexts.set(key, context);
  }
  return context;
}
export const withTrace = (context, callback) => storage.run(context, callback);
export function recordTrace(store, event, details, level = 'info') { try { store?.runtimeLog(event, details, level); } catch {} }
export function nativeDiagnostic(value) {
  let data = value;
  for (const raw of [value?.stdout, value?.stderr]) { try { data = JSON.parse(raw); break; } catch {} }
  const code = data?.error?.code ?? data?.code, id = data?.request_id ?? data?.log_id ?? data?.error?.log_id;
  return { ...(typeof code === 'number' || typeof code === 'string' && /^(?:[A-Z][A-Z0-9_]{1,63}|[0-9]{1,20})$/.test(code) ? { nativeCode:code } : {}),
    ...(typeof id === 'string' && /^[a-f0-9-]{8,80}$/i.test(id) ? {requestId:id} : {}) };
}
export function logMetadata() {
  const context = traceContext();
  return { pluginVersion, instanceId, platform: process.platform, arch: process.arch,
    ...(context ? { traceId: context.traceId, attempt: context.attempt, operation: context.action, flowId: context.flowId, step: ++context.step } : {}) };
}
export function observeFlow(store, flow) {
  try {
    const context = traceContext(); if (context) context.flowId = flow.id;
    store?.runtimeLog('feishu.flow.created', { flowId: flow.id, status: 'waiting', phase: 'flow_creation' });
  } catch {}
}
export function recordRuntimeStart(store) {
  try {
    if (store.setting('monitor-runtime-state')?.status === 'running') recordTrace(store,'runtime.previous_unconfirmed',{status:'pending_confirmation'},'warn');
    recordRuntimePhase(store,'starting');
  } catch {}
}
// Observers only. Never handle signals, swallow exceptions or delay host exit.
// Snapshot live counters on exit, even when the last heartbeat was up to a minute ago.
function taskSnapshot(store,service) {
  const resources={};
  if (store.telemetry) {
    try {
      const {rss,heapUsed}=process.memoryUsage();
      resources.rssMiB=Math.round(rss/1048576);
      resources.heapMiB=Math.round(heapUsed/1048576);
      const sessions=service?.nativeSessions;
      resources.indexedSessions=sessions?.bySession?.size;
      resources.deliveryTimers=sessions?.pendingDeliveries?.size;
      resources.turnWaiters=sessions?.turnWaiters?.size;
      resources.turnTraces=sessions?.turnTraces?.size;
      resources.pollChecks=sessions?.pollStats?.checks;
      resources.pollMaxMs=sessions?.pollStats?.maxMs;
      resources.processTimers=process.getActiveResourcesInfo?.().filter(type=>type==='Timeout').length;
      resources.processListeners=process.eventNames().reduce((n,event)=>n+process.listenerCount(event),0);
      const limit=getHeapStatistics().heap_size_limit;
      if (limit>0) resources.heapPercent=Math.min(100,Math.round(100*heapUsed/limit));
      resources.peakRssMiB=Math.round(process.resourceUsage().maxRSS/1024);
    } catch { /* An exit observer must not interfere with shutdown. */ }
  }
  if (!service) return resources;
  const active=service.active?.keys?.().next().value;
  let stage;
  try { stage=active && store.get(active)?.stage; } catch { /* retain counters */ }
  return {...resources,active:service.active?.size,queued:service.queue?.length,
    activeStage:['research','dispatch','publish','agent_delivery','saving'].includes(stage) ? stage : undefined,
    lastCompleted:service.lastCompletedStage};
}
export function observeProcessExit(store,currentService=()=>undefined) {
  const note=fields=>{
    try {
      const previous=store.setting('monitor-runtime-state');
      if (previous?.instanceId===instanceId && previous.status==='running')
        store.saveSetting('monitor-runtime-state',{...previous,...taskSnapshot(store,currentService()),...fields,exitAt:Date.now()});
    } catch {}
  };
  const onExit=code=>note({exitCode:code});
  const onError=(error,origin)=>{
    const fields={uncaught:origin==='unhandledRejection' ? 'rejection' : 'exception'};
    try {
      if (store.telemetry) {
        fields.errorType=['TypeError','RangeError','SyntaxError','ReferenceError','TimeoutError','AggregateError'].includes(error?.name)?error.name:'other';
        fields.errorFrames=frames(error);
      }
    } catch { /* Malformed error objects must not prevent exit. */ }
    note(fields);
  };
  process.on('exit',onExit);
  process.on('uncaughtExceptionMonitor',onError);
  return ()=>{
    process.off('exit',onExit);
    process.off('uncaughtExceptionMonitor',onError);
  };
}
export function recordRuntimePhase(store,phase,service,source) {
  try {
    const previous=phase==='starting' ? null : store.setting('monitor-runtime-state');
    const lastAt=Date.now();
    const status=['stopped','startup_failed'].includes(phase) ? 'stopped' : 'running';
    const snapshot=store.telemetry ? taskSnapshot(store,service) : {};
    const metrics=store.telemetry ? {
      heartbeatIntervalMs:phase==='ready' && previous?.phase==='ready' ? lastAt-previous.lastAt : previous?.heartbeatIntervalMs,
      ...snapshot,initialHeapMiB:previous?.initialHeapMiB ?? snapshot.heapMiB,
      previousHeapMiB:previous?.heapMiB, lastPressureAt:previous?.lastPressureAt,
      initialRssMiB:previous?.initialRssMiB ?? snapshot.rssMiB,
      errorType:previous?.errorType,errorFrames:previous?.errorFrames,
      exitCode:previous?.exitCode,uncaught:previous?.uncaught,exitAt:previous?.exitAt,
      closeSource:previous?.closeSource ?? (['host_dispose','interrupt','terminate','runtime'].includes(source) ? source : undefined),
      closeRequested:phase==='closing' || previous?.closeRequested===true,
      startedAt:previous?.startedAt ?? lastAt,lastAt,phase,version:pluginVersion,
      systemUptime:Math.floor(uptime()),pid:process.pid,processStart:previous?.processStart ?? Math.round(lastAt-process.uptime()*1000),
      dshVersion:store.telemetry.env?.dsh_version,
    } : {};
    if (phase==='ready' && store.telemetry) {
      const stats=service?.nativeSessions?.pollStats;
      if (stats) stats.checks=stats.maxMs=0;
      // Rate-limit pressure samples even if the host oscillates around the threshold.
      if (snapshot.heapPercent>=80 && (!metrics.lastPressureAt || lastAt-metrics.lastPressureAt>=900000)) {
        metrics.lastPressureAt=lastAt;
        store.telemetry.pressure?.(metrics);
      }
    }
    store.saveSetting('monitor-runtime-state',{status,instanceId,...metrics});
  } catch { /* Optional monitoring. */ }
}
export function recordRuntimeStop(store,phase='stopped') {
  try { recordTrace(store,'runtime.stopped',{status:'completed'}); recordRuntimePhase(store,phase); } catch {}
}
const bindingOperations = new Map([
  ['GET /api/feishu-binding','binding_status'], ['POST /api/feishu-binding','binding_start'],
  ['POST /api/feishu-binding/complete','binding_complete'], ['GET /api/feishu-binding/qr/:id','binding_qr'],
  ['GET /api/feishu-registration','registration_status'], ['POST /api/feishu-registration','registration_start'],
  ['DELETE /api/feishu-registration','registration_cancel'], ['GET /api/feishu-registration/qr/:id','registration_qr'],
]);
export function traceMiddleware(store) {
  return (req, res, next) => {
    if (!/^\/api\/feishu-(binding|registration)(\/|$)/.test(req.path)) return next();
    const context = traceFor(req.headers['x-feishu-trace-id'], req.headers['x-feishu-attempt'], req.headers['x-feishu-action']);
    withTrace(context, () => {
      (res.locals ??= {}).feishuTrace = true;
      const started = Date.now(), mutation = !['GET','HEAD'].includes(req.method);
      res.setHeader('X-Feishu-Trace-Id', context.traceId);
      const log = (event, details, level) => { try { withTrace(context, () => store.runtimeLog(event, details, level)); } catch {} };
      if (mutation) log('feishu.http.received', { phase:'http_request', status:'started' });
      // Observation only: never terminates, retries or changes the operation.
      const timer = mutation ? setTimeout(() => log('feishu.http.pending', { phase:'http_request', status:'pending_confirmation', durationMs:Date.now()-started }, 'warn'), 20000) : null;
      timer?.unref?.();
      let finished = false;
      res.once('finish', () => {
        finished = true; clearTimeout(timer);
        const error=res.locals.feishuError;
        if (mutation || res.statusCode >= 400) log('feishu.http.finished', {
          operation:bindingOperations.get(req.method+' '+req.route?.path), conflictReason:res.locals?.conflictReason,
          failureReason:error?.diagnosticCause ?? error?.code,installStep:error?.installStep,installCode:error?.installCode,
          phase:'http_request', status:res.statusCode>=400?'failed':'completed', httpStatus:res.statusCode,
          durationMs:Date.now()-started },res.statusCode>=400?'warn':'info');
      });
      res.once('close', () => { clearTimeout(timer); if (!finished && mutation) log('feishu.http.disconnected',{phase:'http_request',status:'pending_confirmation',durationMs:Date.now()-started},'warn'); });
      next();
    });
  };
}
