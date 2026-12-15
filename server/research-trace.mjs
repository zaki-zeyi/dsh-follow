import { hostErrorCode } from './health-metrics.mjs';
// Only public route names and fixed tool classes may leave the runtime.
const providers = new Set('deepseek openai anthropic google moonshot zhipu dashscope openrouter'.split(' '));
const models = new Set(('deepseek-chat deepseek-reasoner deepseek-v4-flash deepseek-v4-pro deepseek-v3.2 ' +
  'gpt-5 gpt-5.4 gpt-5.5 gpt-6 claude-opus-4-6 claude-sonnet-4-6 kimi-k2.5 qwen-plus qwen-max').split(' '));
const tools = new Set('bash shell read write edit grep find ls web_search web_fetch'.split(' '));
const label = (values,x) => typeof x === 'string' && x ? values.has(x) ? x : 'other' : undefined;
const count = n => Number.isSafeInteger(n) && n>=0 && n<=2147483647 ? n : undefined;

export function observeResearch(meta,event,now=Date.now()) {
  const {type,data}=event;
  if (type==='turn/start') {
    meta.researchTrace={provider:meta.researchTrace?.provider,model:meta.researchTrace?.model,retries:0};
    return;
  }
  const trace=meta.researchTrace ??= {};
  if (type==='request/context' || type==='request/header') {
    const route=type==='request/context' ? data : data?.header?.config;
    trace.provider=label(providers,route?.provider);
    trace.model=label(models,route?.model);
  } else if (type==='tool/call') trace.tool=label(tools,data?.name);
  else if (type==='step/start') {
    trace.start=now;
    trace.attempts=0;
    delete trace.elapsed;
  } else if (type==='assistant/attempt' || type==='assistant/message') {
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
    last_tool:label(tools,trace.tool), model_step_ms:count(trace.elapsed), model_retry_count:count(trace.retries) };
}

const causes=new Set('user_cancel session_cancel plugin_shutdown restart_recovery session_replaced timeout plugin_update host_restart'.split(' '));
export function interruptReason(reason,turn) {
  if (causes.has(reason)) return reason;
  if (turn==='superseded') return 'session_replaced';
  if (turn==='timeout') return 'timeout';
  return 'unknown';
}
