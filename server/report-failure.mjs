// Execution context is local to the current attempt. Never persist the error or serialize its message.
const attempts=new WeakMap();
const reasons=new Map(Object.entries({
  preflight:'PREFLIGHT_FAILED',authorization:'AUTHORIZATION_CHECK_FAILED',
  workspace:'WORKSPACE_FAILED',research:'RESEARCH_FAILED',receipt:'RECEIPT_FAILED',
  verification:'REPORT_VERIFY_FAILED',archive:'ARCHIVE_FAILED',publish:'PUBLISH_FAILED',
}));
export function reportAttempt(task) {
  const attempt={source:'preflight',last:'none'};
  attempts.set(task,attempt);
  return step=>{
    if (!reasons.has(step)) return;
    attempt.last=attempt.source;
    attempt.source=step;
  };
}
export function reportFailure(task,error,receipt) {
  const step=attempts.get(task);
  const code=error?.code;
  const kind=['ENOENT','EACCES','EPERM','ENOSPC','EMFILE','ECONNRESET','ETIMEDOUT','ENOTFOUND','SQLITE_BUSY'].includes(code)
    ? code : ['TypeError','SyntaxError','TimeoutError','ZodError','AbortError','RangeError'].includes(error?.name) ? error.name :
    Number.isInteger(error?.status) && error.status>=400 && error.status<600 ? (error.status<500?'http_4xx':'http_5xx') : 'other';
  const delivery=task.publication?.status==='published' ? 'published' :
    receipt.document_verified ? 'verified' : receipt.delivery_timeout_receipt ??
    (receipt.receipt_error || receipt.receipt_last_error ? 'receipt_error' :
    ['verification','archive'].includes(step?.source) ? 'candidate' : step?.source==='receipt' ? 'unverified' : 'unknown');
  return {fallback:reasons.get(step?.source) ?? 'UNKNOWN_ERROR',fields:{
    failure_source:step?.source, last_completed_step:step?.last, failure_kind:kind, delivery_state:delivery}};
}
