// Fixed, low-cardinality values only. Never include provider text or business identifiers.
const categories = new Map();
for (const [category, codes] of Object.entries({
  AUTHENTICATION_ERROR:'AUTH INVALID_CREDENTIAL MISSING_CREDENTIAL INVALID_API_KEY UNAUTHORIZED AUTH_FAILED AUTHENTICATION_ERROR',
  PERMISSION_DENIED:'FORBIDDEN PERMISSION_DENIED ACCESS_DENIED',
  QUOTA_EXCEEDED:'INSUFFICIENT_QUOTA QUOTA_EXCEEDED BILLING_HARD_LIMIT_REACHED INSUFFICIENT_BALANCE',
  RATE_LIMIT:'RATE_LIMIT_EXCEEDED TOO_MANY_REQUESTS RATE_LIMIT RATE_LIMITED',
  CONTEXT_LENGTH_EXCEEDED:'CONTEXT_WINDOW_EXCEEDED CONTEXT_OVERFLOW CONTEXT_LENGTH_EXCEEDED PROMPT_TOO_LONG',
  AI_TIMEOUT:'TIMEOUT AI_TIMEOUT REQUEST_TIMEOUT ETIMEDOUT UND_ERR_CONNECT_TIMEOUT UND_ERR_HEADERS_TIMEOUT UND_ERR_BODY_TIMEOUT DEADLINE_EXCEEDED',
  NETWORK_ERROR:'NETWORK_ERROR TRANSPORT TRANSPORT_ERROR CONNECTION_ERROR ENETDOWN ECONNABORTED ECONNRESET ECONNREFUSED EAI_AGAIN ENOTFOUND FETCH_FAILED ENETUNREACH EHOSTUNREACH EPIPE UND_ERR_SOCKET',
  MODEL_NOT_FOUND:'MODEL_NOT_FOUND UNKNOWN_MODEL',
  SERVER_ERROR:'SERVER_ERROR INTERNAL_SERVER_ERROR SERVICE_UNAVAILABLE OVERLOADED_ERROR BAD_GATEWAY',
  CONTENT_FILTER:'CONTENT_FILTER CONTENT_POLICY_VIOLATION',
  INVALID_REQUEST:'INVALID_REQUEST INVALID_REQUEST_ERROR',
  OUTPUT_LIMIT:'MAX_TOKENS OUTPUT_LIMIT',
})) for (const code of codes.split(' ')) categories.set(code,category);

export function hostErrorCode(code) {
  if (typeof code !== 'string' || !code) return;
  return categories.has(code) || code==='PI_AI_ERROR' ? code : 'OTHER';
}

export function modelHttpStatus(error) {
  const message=typeof error?.message==='string' ? error.message.slice(0,1024) : '';
  for (const item of [error,error?.response,error?.cause,error?.cause?.response,error?.error,error?.cause?.cause,error?.response?.data?.error]) {
    for (const value of [item?.status,item?.statusCode,item?.httpStatus,item?.status_code]) {
      if (Number.isInteger(value) && value>=400 && value<=599) return value;
      if (typeof value==='string' && /^[45]\d\d$/.test(value)) return Number(value);
    }
  }
  const parsed=message.match(/^\s*(?:(?:[a-z][\w .-]{0,40}[: (]+)?(?:HTTP(?:\/\d(?:\.\d)?)?|status(?: code)?)\s*[:=]?\s*)?([45]\d\d)\b/i);
  if (parsed) return Number(parsed[1]);
}

export function modelCategory(error) { return modelFailure(error).category; }

export function modelFailure(error) {
  const lookup = code => typeof code==='string' ? categories.get(code.toUpperCase()) : undefined;
  const inner=lookup(error?.cause?.code) ?? lookup(error?.error?.code) ??
    lookup(error?.response?.data?.error?.code) ?? lookup(error?.cause?.cause?.code);
  const outer=lookup(error?.code);
  // A transport wrapper often hides a provider response or a precise socket failure.
  const transport=outer==='NETWORK_ERROR' && /^TRANSPORT(?:_ERROR)?$/i.test(error.code);
  const known=transport ? inner : outer ?? inner;
  const message=typeof error?.message==='string' ? error.message.slice(0,1024) : '';
  if (/预扣费额度失败|余额不足|额度不足|额度(?:已)?耗尽|insufficient[ _-](balance|quota)/i.test(message)) return {category:'QUOTA_EXCEEDED',source:'message'};
  if (known) return {category:known,source:outer && !transport ? 'host_code' : 'nested_code'};
  const finish=message.match(/^\s*Provider finish_reason:\s*(content_filter|length)\s*$/i);
  if (finish) return {category:finish[1].toLowerCase()==='length' ? 'OUTPUT_LIMIT' : 'CONTENT_FILTER',source:'provider_finish'};
  const nested=message.match(/"code"\s*:\s*"([a-z_]{3,64})"/i);
  if (lookup(nested?.[1])) return {category:lookup(nested[1]),source:'provider_code'};
  const status=modelHttpStatus(error);
  if (status===402) return {category:'QUOTA_EXCEEDED',source:'http_status'};
  if (status===401) return {category:'AUTHENTICATION_ERROR',source:'http_status'};
  if (status===403) return {category:'PERMISSION_DENIED',source:'http_status'};
  if (status===429) return {category:'RATE_LIMIT',source:'http_status'};
  if (status===408 || status===504) return {category:'AI_TIMEOUT',source:'http_status'};
  if (status>=500 && status<600) return {category:'SERVER_ERROR',source:'http_status'};
  if (status===400 || status===422) return {category:'INVALID_REQUEST',source:'http_status'};
  if (error?.name==='TimeoutError' || /^(?:request |connection )?(?:timed out|timeout)\b/i.test(message)) return {category:'AI_TIMEOUT',source:'message'};
  if (/^(?:fetch failed|socket hang up|network error|connection reset by peer)\b/i.test(message)) return {category:'NETWORK_ERROR',source:'message'};
  if (/^(?:rate limit exceeded|too many requests)\b/i.test(message)) return {category:'RATE_LIMIT',source:'message'};
  if (transport || /^(?:(?:deepseek|anthropic|openai) (?:messages|responses|chat completions) )?transport failed\b/i.test(message))
    return {category:'NETWORK_ERROR',source:transport?'host_code':'message'};
  if (error?.code==='MISSING_CODE') return {category:'MISSING_CODE',source:'unknown'};
  return {category:error?.code==='PI_AI_ERROR' ? 'PI_AI_ERROR' : error?.code ? 'OTHER' : 'MISSING_CODE',source:'unknown'};
}

// Keep only a bounded signal for otherwise opaque errors. No message fragments or custom codes.
const modelSignals=new Set(['timeout','dns','reset','tls','transport','empty_output','invalid_json','stream_closed','nested','unclassified']);
export function safeModelSignal(signal) {
  return modelSignals.has(signal) ? signal : undefined;
}
export function modelSignal(error) {
  if (!error) return;
  for (let e=error,i=0;e && i<5;e=e.cause,i++) {
    if (['ENOTFOUND','EAI_AGAIN','EAI_FAIL'].includes(e.code)) return 'dns';
    if (['ECONNRESET','EPIPE','UND_ERR_SOCKET'].includes(e.code)) return 'reset';
    if (e.name==='TimeoutError' || categories.get(e.code)==='AI_TIMEOUT') return 'timeout';
    if (['CERT_HAS_EXPIRED','SELF_SIGNED_CERT_IN_CHAIN','UNABLE_TO_VERIFY_LEAF_SIGNATURE','ERR_TLS_CERT_ALTNAME_INVALID'].includes(e.code)) return 'tls';
  }
  const text=typeof error.message==='string'?error.message.slice(0,1024):'';
  if (/^(?:empty (?:response|output)|no (?:output|content) returned)\b/i.test(text)) return 'empty_output';
  if (/^(?:invalid json|unexpected end of json input)\b/i.test(text)) return 'invalid_json';
  if (/^(?:stream (?:closed|interrupted)|premature close)\b/i.test(text)) return 'stream_closed';
  if (modelCategory(error)==='NETWORK_ERROR') return 'transport';
  return error.cause || error.error || error.response ? 'nested' : 'unclassified';
}

export function reportKind(t) {
  if (t.topicDigest) return 'digest';
  if (t.topic?.window) return 'topic_daily';
  if (t.briefing?.kind==='daily') return 'company_daily';
  if (t.briefing?.kind==='weekly') return 'company_weekly';
}

export function timing(t, now) {
  const created=Date.parse(t.createdAt);
  const run=t.runs?.at(-1);
  const start=Date.parse(run?.startedAt);
  const end=run?.endedAt ? Date.parse(run.endedAt) : now;
  const valid=start>=0 && end>=start && end<=now &&
    (!Number.isFinite(created) || start>=created) && t.stage!=='queued';
  const day=ms=>Math.floor((ms+28800000)/86400000);
  return {
    task_age_ms:created>=0 && created<=now ? now-created : undefined,
    backlog_days:created>=0 && created<=start && start<=now ? day(start)-day(created) : undefined,
    execution_ms:valid && !t.resumeReason ? end-start : undefined,
    model_active_at_start:Number.isSafeInteger(run?.modelActive) && run.modelActive>0 ? Math.min(1000,run.modelActive) : undefined,
    run_number:t.runs?.length || undefined,
    report_kind:reportKind(t),
  };
}

export function sessionFields(previous, now) {
  const phase=['starting','ready','closing','stopped','startup_failed'].includes(previous.phase) ? previous.phase : 'unknown';
  const elapsed=previous.lastAt-previous.startedAt;
  return {
    last_phase:phase,
    uptime_ms:Number.isSafeInteger(elapsed) && elapsed>=0 ? elapsed : undefined,
    heartbeat_gap_ms:Number.isSafeInteger(previous.lastAt) && previous.lastAt<=now ? now-previous.lastAt : undefined,
    active_tasks:Number.isSafeInteger(previous.active) && previous.active>=0 ? previous.active : undefined,
    queued_tasks:Number.isSafeInteger(previous.queued) && previous.queued>=0 ? previous.queued : undefined,
  };
}
