import { modelCategory } from './health-metrics.mjs';
// Only fixed categories can cross the telemetry boundary. Never forward custom model
// names, raw provider messages, CLI output, document names or route parameters.
const allowed = words => {
  const values = new Set(words.split(' '));
  return value => values.has(value) ? value : undefined;
};
const role = allowed('company companyIndex analysisIndex topicTotal report source minutes');
const step = allowed('preflight verify_owner draft_read write commit directory create fetch update upload rename draft_create_check draft_verify document_id shutdown legacy_lock create_check report_verify upload_check index_verify facts_verify revision_check response_check');
const reason = allowed('LARK_CLI_NOT_FOUND LARK_CLI_INSTALL_FAILED LARK_CLI_INSTALL_CHECK_FAILED CLI_LAUNCH_FAILED CLI_INVALID_RESPONSE FEISHU_USER_CHECK_FAILED APP_MISMATCH_OR_MISSING SCOPE_MISSING ACCOUNT_MISMATCH USER_AUTH_REQUIRED PROFILE_CONFLICT LOCAL_KEY_UNAVAILABLE CLI_NOT_FOUND LOCAL_STORAGE_DENIED PERMISSION_DENIED TIMEOUT NETWORK_ERROR REMOTE_SERVICE_ERROR AUTH_EXPIRED CANCELLED UNKNOWN_ERROR FEISHU_POLICY_RESTRICTED FEISHU_CHECK_TIMEOUT FEISHU_CHECK_NETWORK_ERROR ENOSPC ECONNRESET ETIMEDOUT ECONNREFUSED EAI_AGAIN ENOTFOUND INVALID_JSON MISSING_URL MISSING_CONTENT MISSING_REVISION TRUNCATED READBACK_PENDING PRIOR_WRITE_PENDING OWNER_MISMATCH');
const model = allowed('INVALID_REQUEST CONTENT_FILTER PI_AI_ERROR AI_TIMEOUT RATE_LIMIT RATE_LIMITED CONTEXT_LENGTH_EXCEEDED AUTHENTICATION_ERROR SERVER_ERROR');
const end = allowed('completed error canceled cancelled aborted interrupted superseded timeout');
const operation = allowed('background_verify binding_status binding_start binding_complete binding_qr registration_status registration_start registration_cancel registration_qr listener_spawn listener_startup listener_disconnected listener_permission wechat_connect wechat_poll wechat_dispatch wechat_send');
const policy = allowed('waiting stopped exhausted paused_quota');
export function diagnosticFields(details, error) {
  const vendor = details.nativeCode ?? error?.nativeCode;
  const cause = reason(error?.diagnosticCause) ?? reason(error?.code) ?? reason(error?.cause?.code);
  const modelCode = details.turnEnd==='error'
    ? modelCategory({code:details.modelCategory ?? details.modelCode ?? model(error?.code)})
    : model(details.modelCode) ?? model(error?.code);
  return {
    save_role:role(details.role), save_step:step(error?.saveStep) ?? step(details.saveStep),
    failure_reason:cause, operation:operation(details.operation), retry_state:policy(details.retryState),
    model_code:modelCode, turn_end:end(details.turnEnd),
    vendor_code:['string','number'].includes(typeof vendor) && /^\d{3,9}$/.test(String(vendor)) ? String(vendor) : undefined,
  };
}
export function saveError(error, saveStep, diagnosticCause, nativeCode) {
  // Keep diagnostic metadata out of serialized application errors.
  try {
    Object.defineProperties(error, {
      saveStep:{value:saveStep}, diagnosticCause:{value:diagnosticCause},
      nativeCode:{value:nativeCode ?? error.nativeCode},
    });
  } catch { /* Preserve the original rejection even for a frozen error. */ }
  return error;
}
