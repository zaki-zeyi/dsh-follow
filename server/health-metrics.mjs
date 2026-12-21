// Fixed, low-cardinality values only. Never include provider text or business identifiers.
const categories = new Map();
for (const [category, codes] of Object.entries({
  AUTHENTICATION_ERROR:'AUTH INVALID_CREDENTIAL MISSING_CREDENTIAL INVALID_API_KEY UNAUTHORIZED AUTH_FAILED AUTHENTICATION_ERROR',
  PERMISSION_DENIED:'FORBIDDEN PERMISSION_DENIED ACCESS_DENIED',
  QUOTA_EXCEEDED:'INSUFFICIENT_QUOTA QUOTA_EXCEEDED BILLING_HARD_LIMIT_REACHED INSUFFICIENT_BALANCE',
  RATE_LIMIT:'RATE_LIMIT_EXCEEDED TOO_MANY_REQUESTS RATE_LIMIT RATE_LIMITED',
  CONTEXT_LENGTH_EXCEEDED:'CONTEXT_WINDOW_EXCEEDED CONTEXT_OVERFLOW CONTEXT_LENGTH_EXCEEDED PROMPT_TOO_LONG',
  AI_TIMEOUT:'TIMEOUT AI_TIMEOUT REQUEST_TIMEOUT ETIMEDOUT UND_ERR_CONNECT_TIMEOUT UND_ERR_HEADERS_TIMEOUT UND_ERR_BODY_TIMEOUT DEADLINE_EXCEEDED',
  NETWORK_ERROR:'NETWORK_ERROR TRANSPORT ECONNRESET ECONNREFUSED EAI_AGAIN ENOTFOUND FETCH_FAILED ENETUNREACH EHOSTUNREACH EPIPE UND_ERR_SOCKET',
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
  for (const item of [error,error?.response,error?.cause,error?.cause?.response,error?.error]) {
    for (const value of [item?.status,item?.statusCode,item?.httpStatus,item?.status_code]) {
      if (Number.isInteger(value) && value>=400 && value<=599) return value;
      if (typeof value==='string' && /^[45]\d\d$/.test(value)) return Number(value);
    }
  }
  const parsed=message.match(/^\s*(?:(?:[a-z][\w .-]{0,40}[: (]+)?(?:HTTP(?:\/\d(?:\.\d)?)?|status(?: code)?)\s*[:=]?\s*)?([45]\d\d)\b/i);
  if (parsed) return Number(parsed[1]);
}

export function modelCategory(error) {
  const lookup = code => typeof code==='string' ? categories.get(code.toUpperCase()) : undefined;
  const known=lookup(error?.code) ?? lookup(error?.cause?.code) ?? lookup(error?.error?.code) ??
    lookup(error?.response?.data?.error?.code) ?? lookup(error?.cause?.cause?.code);
  const message=typeof error?.message==='string' ? error.message.slice(0,1024) : '';
  if (/预扣费额度失败|余额不足|额度不足|额度(?:已)?耗尽|insufficient[ _-](balance|quota)/i.test(message)) return 'QUOTA_EXCEEDED';
  if (known) return known;
  const finish=message.match(/^\s*Provider finish_reason:\s*(content_filter|length)\s*$/i);
  if (finish) return finish[1].toLowerCase()==='length' ? 'OUTPUT_LIMIT' : 'CONTENT_FILTER';
  const nested=message.match(/"code"\s*:\s*"([a-z_]{3,64})"/i);
  if (lookup(nested?.[1])) return lookup(nested[1]);
  const status=modelHttpStatus(error);
  if (status===402) return 'QUOTA_EXCEEDED';
  if (status===401) return 'AUTHENTICATION_ERROR';
  if (status===403) return 'PERMISSION_DENIED';
  if (status===429) return 'RATE_LIMIT';
  if (status===408 || status===504) return 'AI_TIMEOUT';
  if (status>=500 && status<600) return 'SERVER_ERROR';
  if (status===400 || status===422) return 'INVALID_REQUEST';
  if (error?.name==='TimeoutError' || /^(?:request |connection )?(?:timed out|timeout)\b/i.test(message)) return 'AI_TIMEOUT';
  if (/^(?:fetch failed|socket hang up|network error|connection reset by peer)\b/i.test(message)) return 'NETWORK_ERROR';
  if (/^(?:rate limit exceeded|too many requests)\b/i.test(message)) return 'RATE_LIMIT';
  if (error?.code==='MISSING_CODE') return 'MISSING_CODE';
  return error?.code==='PI_AI_ERROR' ? 'PI_AI_ERROR' : error?.code ? 'OTHER' : 'MISSING_CODE';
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
