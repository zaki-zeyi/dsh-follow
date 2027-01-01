import { hostErrorCode, modelCategory, modelHttpStatus } from './health-metrics.mjs';
// Only public route names and fixed tool classes may leave the runtime.
const providers = new Set('deepseek openai anthropic google moonshot zhipu dashscope openrouter'.split(' '));
const models = new Set(('deepseek-chat deepseek-reasoner deepseek-v4-flash deepseek-v4-pro deepseek-v3.2 ' +
  'gpt-5 gpt-5.4 gpt-5.5 gpt-6 claude-opus-4-6 claude-sonnet-4-6 kimi-k2.5 qwen-plus qwen-max').split(' '));
const tools = new Set('bash shell read write edit grep find ls web_search web_fetch'.split(' '));
const label = (values,x) => typeof x === 'string' && x ? values.has(x) ? x : 'other' : undefined;
const count = n => Number.isSafeInteger(n) && n>=0 && n<=2147483647 ? n : undefined;

// Correlation IDs live only for the current turn, never in terminal JSON.
const lastCalls = new WeakMap();
const pendingSearches = new WeakMap();
const runningTools = new WeakMap();

// Keep call IDs in memory only. Out-of-order parallel tool results must
// not make a still-running tool appear to be a model wait.
function observeActivity(trace,type,data,now) {
  let running=runningTools.get(trace);
  if (type==='tool/call') {
    if (!running) runningTools.set(trace,running=new Set());
    if (typeof data?.callId==='string' && data.callId) running.add(data.callId);
  } else if (type==='tool/result') {
    running?.delete(data?.message?.toolCallId);
  }
  trace.pendingTools=running?.size ?? 0;
  const activity=trace.pendingTools || type==='tool/call' ? 'tool' :
    type==='tool/result' ? 'after_tool' : type==='assistant/message' ? 'after_output' : 'model';
  if (trace.activity!==activity || type==='step/start') trace.activityAt=now;
  trace.activity=activity;
}
const searchReasons = new Set(['QUOTA_EXCEEDED','AUTHENTICATION_ERROR','PERMISSION_DENIED',
  'RATE_LIMIT','AI_TIMEOUT','NETWORK_ERROR','SERVER_ERROR','INVALID_REQUEST','OTHER']);

// Inspect the tool's error envelope locally. Never persist content, provider text or URLs.
function toolFailure(message, prefix) {
  const details=message.details;
  const envelope=details?.error ?? message.error;
  const explicit=modelHttpStatus(message) ?? modelHttpStatus(details) ?? modelHttpStatus(envelope);
  const header=prefix.match(/^\s*(?:(?:[\w .-]{1,64} API error\s*[:(]?\s*)?HTTP(?:\/[\d.]+)?\s*[:=]?\s*|(?:status(?: code)?|response status)\s*[:=]\s*)([45]\d\d)\b/i);
  const status=explicit ?? (header ? Number(header[1]) : undefined);
  if (!status && message.isError!==true && !envelope) return;
  const text=typeof envelope==='string' ? envelope : envelope?.message ?? details?.message;
  const messageText=typeof text==='string' && text ? text.slice(0,1024) : prefix;
  const error={status,code:envelope?.code ?? details?.code ?? message.code,
    cause:envelope?.cause, name:envelope?.name, message:messageText};
  const http=status ?? modelHttpStatus(error);
  let reason=modelCategory(error);
  if (!searchReasons.has(reason) || reason==='OTHER') {
    for (const [pattern,category] of [
      [/rate[ _-]?limit|too many requests|请求过于频繁|限流/i,'RATE_LIMIT'],
      [/invalid api key|missing api key|unauthorized|未授权|鉴权失败/i,'AUTHENTICATION_ERROR'],
      [/permission denied|forbidden|无权限|权限不足/i,'PERMISSION_DENIED'],
      [/timeout|timed out|超时/i,'AI_TIMEOUT'],
      [/fetch failed|network error|ENOTFOUND|ECONNRESET|网络错误/i,'NETWORK_ERROR'],
    ]) if (pattern.test(messageText)) { reason=category; break; }
  }
  return {status:http,reason:searchReasons.has(reason) ? reason : 'OTHER'};
}

function recordSearch(trace,message) {
  const pending=pendingSearches.get(trace);
  const kind=pending?.get(message?.toolCallId);
  if (!kind) return false;
  pending.delete(message.toolCallId);
  const content=message.content;
  const text=typeof content==='string' ? content : Array.isArray(content) ? content.find(c=>c?.type==='text')?.text : '';
  const prefix=typeof text==='string' ? text.slice(0,1024) : '';
  const failure=toolFailure(message,prefix);
  if (failure) {
    trace[kind+'Failed']++;
    trace[kind+'Reason']=failure.reason;
    trace[kind+'Status']=failure.status;
    if (failure.reason==='RATE_LIMIT' || failure.status===429) trace[kind+'Limited']=true;
  } else if (message.isError===false) trace[kind+'Succeeded']++;
  return true;
}

export function observeResearch(meta,event,now=Date.now()) {
  const {type,data}=event;
  if (type==='turn/start') {
    meta.researchTrace={provider:meta.researchTrace?.provider,model:meta.researchTrace?.model,retries:0,progressAt:now};
    return;
  }
  const trace=meta.researchTrace ??= {};
  if (['step/start','tool/call','tool/result','assistant/message','assistant/attempt','request/context','request/header'].includes(type))
    observeActivity(trace,type,data,now);
  if (['step/start','tool/call','tool/result','assistant/message'].includes(type)) trace.progressAt=now;
  if (type==='tool/call' || type==='tool/result') trace.lastToolAt=now;
  if (type==='assistant/attempt' || type==='assistant/message') trace.lastModelAt=now;
  if (type==='request/context' || type==='request/header') {
    const route=type==='request/context' ? data : data?.header?.config;
    trace.provider=label(providers,route?.provider);
    trace.model=label(models,route?.model);
  } else if (type==='tool/call') {
    trace.tool=label(tools,data?.name);
    trace.toolState='called';
    if (typeof data?.callId==='string') lastCalls.set(trace,data.callId);
    else lastCalls.delete(trace);
    // A fetch after a failed search is an observable follow-up, not proof of verified coverage.
    const kind=trace.tool==='web_search' ? 'search' : trace.tool==='web_fetch' && trace.searchFailed ? 'fetch' : null;
    if (!kind) return;
    let pending=pendingSearches.get(trace);
    if (!pending) pendingSearches.set(trace,pending=new Map());
    if (pending.has(data.callId)) return;
    if (typeof data.callId==='string' && data.callId) pending.set(data.callId,kind);
    trace[kind+'Calls']=(trace[kind+'Calls'] ?? 0)+1;
    trace[kind+'Failed'] ??= 0;
    trace[kind+'Succeeded'] ??= 0;
    return true;
  } else if (type==='tool/result') {
    if (lastCalls.has(trace) && data?.message?.toolCallId===lastCalls.get(trace)) {
      trace.toolState=data.message.isError || data.message.error ? 'error' :
        data.message.isError===false ? 'success' : 'returned';
      lastCalls.delete(trace);
    }
    return recordSearch(trace,data?.message);
  }
  else if (type==='step/start') {
    trace.start=now;
    trace.attempts=0;
    delete trace.elapsed;
  } else if (type==='assistant/attempt' || type==='assistant/message') {
    const content=data?.message?.content;
    if (type==='assistant/message' && !data?.interrupted && (typeof content==='string' ? content.trim() :
      Array.isArray(content) && content.some(c=>c?.type==='text' && typeof c.text==='string' && c.text.trim()))) trace.output=true;
    if (trace.start===undefined) return;
    if (trace.attempts++) trace.retries=(trace.retries ?? 0)+1;
    trace.elapsed=count(now-trace.start);
  }
}

export function researchFields(terminal) {
  const trace=terminal?.researchTrace;
  const host_error_code=hostErrorCode(terminal?.lastTurnErrorCode);
  if (!trace) return {host_error_code};
  return { host_error_code, model_provider:label(providers,trace.provider), model_name:label(models,trace.model),
    ...(count(trace.searchCalls) ? {
      search_http_status:modelHttpStatus({status:trace.searchStatus}),
      search_rate_limited:trace.searchLimited===true,
      post_failure_fetch_http_status:modelHttpStatus({status:trace.fetchStatus}),
      search_calls:trace.searchCalls, search_failed:count(trace.searchFailed), search_succeeded:count(trace.searchSucceeded),
      post_failure_fetch_calls:count(trace.fetchCalls) ?? 0,
      post_failure_fetch_successes:count(trace.fetchSucceeded) ?? 0,
      post_failure_fetch_failures:count(trace.fetchFailed) ?? 0,
      post_failure_fetch_last_error:searchReasons.has(trace.fetchReason) ? trace.fetchReason : undefined,
      search_last_error:searchReasons.has(trace.searchReason) ? trace.searchReason : undefined,
    } : {}),
    last_tool_state:['called','error','success','returned'].includes(trace.toolState)?trace.toolState:undefined,
    last_tool:label(tools,trace.tool), model_step_ms:count(trace.elapsed), model_retry_count:count(trace.retries) };
}

const causes=new Set('user_cancel session_cancel plugin_shutdown restart_recovery session_replaced timeout plugin_update host_restart'.split(' '));
export function interruptReason(reason,turn) {
  if (causes.has(reason)) return reason;
  if (turn==='superseded') return 'session_replaced';
  if (turn==='timeout') return 'timeout';
  return 'unknown';
}
