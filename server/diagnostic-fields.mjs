import { modelCategory } from './health-metrics.mjs';
// Only fixed categories can cross the telemetry boundary. Never forward custom model
// names, raw provider messages, CLI output, document names or route parameters.
const allowed = words => {
  const values = new Set(words.split(' '));
  return value => values.has(value) ? value : undefined;
};
const role = allowed('company companyIndex analysisIndex topicTotal report source minutes');
const step = allowed('preflight verify_owner draft_read write commit directory create fetch update upload rename draft_create_check draft_verify document_id shutdown legacy_lock create_check report_verify upload_check index_verify facts_verify revision_check response_check');
const reason = allowed('LIBRARY_INVALID_JSON LIBRARY_INVALID_SCHEMA LIBRARY_DUPLICATES LIBRARY_TOO_LARGE LIBRARY_INVALID_RESPONSE LIBRARY_READ_FAILED LIBRARY_CHANGED LIBRARY_DOCUMENT_DELETED LIBRARY_INDEX_AMBIGUOUS FOLDER_AMBIGUOUS FOLDER_INDEX_AMBIGUOUS LARK_CLI_UNAVAILABLE LIBRARY_TIMEOUT FEISHU_LOCAL_KEY_UNAVAILABLE FEISHU_AUTH_REQUIRED FEISHU_DOCUMENT_DENIED FEISHU_NETWORK_ERROR LARK_QRCODE_GENERATION_FAILED DELIVERY_TIMEOUT SUBMISSION_TIMEOUT FEISHU_DRIVE_SCOPE_REQUIRED MODEL_AUTH_PAUSED MODEL_RATE_PAUSED MODEL_NETWORK_PAUSED DIRECTORY_MISMATCH LARK_CLI_NOT_FOUND LARK_CLI_INCOMPATIBLE CLI_NOT_CONFIGURED LARK_CLI_INSTALL_FAILED LARK_CLI_INSTALL_CHECK_FAILED CLI_LAUNCH_FAILED CLI_INVALID_RESPONSE CLI_REJECTED AUTHORIZATION_PENDING FEISHU_USER_CHECK_FAILED APP_MISMATCH_OR_MISSING SCOPE_MISSING ACCOUNT_MISMATCH USER_AUTH_REQUIRED PROFILE_CONFLICT LOCAL_KEY_UNAVAILABLE CLI_NOT_FOUND LOCAL_STORAGE_DENIED PERMISSION_DENIED TIMEOUT NETWORK_ERROR REMOTE_SERVICE_ERROR AUTH_EXPIRED CANCELLED UNKNOWN_ERROR FEISHU_POLICY_RESTRICTED FEISHU_CHECK_TIMEOUT FEISHU_CHECK_NETWORK_ERROR ENOSPC ECONNRESET ETIMEDOUT ECONNREFUSED EAI_AGAIN ENOTFOUND INVALID_JSON MISSING_URL MISSING_CONTENT MISSING_REVISION TRUNCATED READBACK_PENDING PRIOR_WRITE_PENDING OWNER_MISMATCH');
const model = allowed('INVALID_REQUEST CONTENT_FILTER PI_AI_ERROR AI_TIMEOUT RATE_LIMIT RATE_LIMITED CONTEXT_LENGTH_EXCEEDED AUTHENTICATION_ERROR SERVER_ERROR');
const end = allowed('completed error canceled cancelled aborted interrupted superseded timeout');
const operation = allowed('background_verify binding_status binding_start binding_complete binding_qr registration_status registration_start registration_cancel registration_qr listener_missing listener_spawn listener_startup listener_disconnected listener_permission wechat_connect wechat_poll wechat_dispatch wechat_send');
const policy = allowed('waiting stopped exhausted paused_quota paused_model_auth paused_model_missing');
const create = allowed('success rejected timeout missing_url unknown');
const lookup = allowed('by_title by_id not_found invalid_link multiple truncated denied query_failed');
const conflict = allowed('setup_busy confirmation_busy qr_busy app_mismatch flow_missing flow_replaced expired exchange_timeout exchange_denied exchange_pending exchange_failed policy_restricted tasks_busy unknown');
export function saveFields(details) {
  const count = details.lookup?.count;
  return {
    create_result:create(details.createResult), lookup_result:lookup(details.lookup?.result),
    lookup_match_count:Number.isSafeInteger(count) && count>=0 ? Math.min(count,10000) : undefined
  };
}
export function diagnosticFields(details, error) {
  const vendor = details.nativeCode ?? error?.nativeCode;
  const cause = reason(error?.diagnosticCause) ?? reason(error?.code) ?? reason(error?.cause?.code);
  const modelCode = details.turnEnd==='error'
    ? modelCategory({code:details.modelCategory ?? details.modelCode ?? model(error?.code)})
    : model(details.modelCode) ?? model(error?.code);
  return {
    conflict_reason:conflict(details.conflictReason),
    save_role:role(details.role), save_step:step(error?.saveStep) ?? step(details.saveStep),
    ...(error?.code==='LARK_CLI_INSTALL_FAILED' ? {
      cli_install_stage:['directory','extractor','download','install','verify','cleanup'].includes(error.installStep) ? error.installStep : 'unknown',
      cli_install_reason:transportCodes.get(error.installCode) ?? (['EPERM','EACCES','EROFS'].includes(error.installCode) ? 'permission' :
        ['ENOSPC','ENOENT','INTEGRITY_MISMATCH'].includes(error.installCode) ? error.installCode : 'unknown'),
    } : {}),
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

const transportCodes = new Map();
for (const [stage,codes] of Object.entries({
  dns:'ENOTFOUND EAI_AGAIN EAI_FAIL',
  tcp:'ECONNRESET ECONNREFUSED ECONNABORTED EPIPE EHOSTUNREACH ENETDOWN ENETUNREACH UND_ERR_SOCKET',
  timeout:'ETIMEDOUT UND_ERR_CONNECT_TIMEOUT UND_ERR_HEADERS_TIMEOUT UND_ERR_BODY_TIMEOUT',
  tls:'CERT_HAS_EXPIRED ERR_TLS_CERT_ALTNAME_INVALID UNABLE_TO_VERIFY_LEAF_SIGNATURE DEPTH_ZERO_SELF_SIGNED_CERT SELF_SIGNED_CERT_IN_CHAIN UNABLE_TO_GET_ISSUER_CERT_LOCALLY ERR_SSL_WRONG_VERSION_NUMBER',
  proxy:'UND_ERR_PRX_TLS ERR_PROXY_CONNECTION_FAILED',
})) for (const code of codes.split(' ')) transportCodes.set(code,stage);

export function networkFields(error,details={}) {
  // fetch wraps socket errors. Never serialize the URL, hostname or exception message.
  let code;
  for (let e=error,i=0;e && i<5;e=e.cause,i++) {
    if (transportCodes.has(e.code)) { code=e.code; break; }
    if (e.name==='TimeoutError') { code='ETIMEDOUT'; break; }
  }
  const ms = details.cycleMs;
  return {
    network_error_code:code ?? 'unknown',
    network_error_stage:transportCodes.get(code) ?? (error?.rejected ? 'rejected' :
      error?.httpStatus ? 'response' : details.operation==='wechat_dispatch' ? 'dispatch' : 'unknown'),
    // A delayed cycle is consistent with suspend or event-loop stalls, not proof of either.
    poll_cycle_ms:Number.isSafeInteger(ms) && ms>=0 && ms<=2147483647 ? ms : undefined,
    long_cycle:Number.isSafeInteger(ms) && ms>=0 ? ms>90000 : undefined,
    reconnect_attempt:Number.isInteger(details.attempt) && details.attempt>=0 ? details.attempt+1 : undefined,
  };
}
