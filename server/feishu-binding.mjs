import { renderFeishuQr } from './feishu-qr.mjs';
import { botPolicyMessage, bindingRestrictionSource, isPolicyRestriction, policyCode, policyMessage } from './feishu-policy.mjs';
import { observeFlow, recordTrace } from './connection-trace.mjs';
import { FeishuRegistration } from './feishu-registration.mjs';
import { installFeishuMonitor, classifyFeishuError, verificationTransportCode } from './feishu-monitor.mjs';
import { feishuVerifyTimeout, feishuLocalStatusTimeout, feishuConfirmTimeout } from './feishu-status-timeouts.mjs';
import { saveFeishuProfile } from './feishu-profile.mjs';
import { defaultLarkAbsent } from './lark-launch.mjs';
import { runLark } from './lark-cli.mjs';
import { inspectLarkCli, createBindingCliPreflight } from './lark-setup.mjs';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { agentDeliverySchema } from './agent-delivery.mjs';
import { ServiceError } from './service.mjs';
import { applicationSchema, cliFor, isRegisteredFeishuApplication, privateMessageScope } from './feishu-application.mjs';
export const requiredScopes = ['auth:user.id:read', 'contact:user.basic_profile:readonly', 'docx:document:create', 'docx:document:write_only', 'docx:document:readonly', 'docs:document:import', 'docs:document.media:upload', 'docs:document.media:download', 'drive:drive.metadata:readonly', 'space:document:retrieve', 'space:document:delete', 'drive:file:upload', 'drive:file:download', 'space:folder:create', 'offline_access'];
export const optionalScopes = ['space:document:retrieve','space:document:delete'];
export const requiredTenantScopes = ['im:message:send_as_bot'];
const loginAdvice = {
  LARK_CLI_INCOMPATIBLE:'当前飞书 CLI 不支持绑定所需的命令参数，请重新检查绑定以修复。',
  CLI_NOT_CONFIGURED:'飞书应用尚未配置，请检查应用设置后重新绑定。',
  PERMISSION_DENIED:'飞书拒绝访问，请确认扫码账号有当前应用的使用权限。',
};
function bindingFailure(error, status, fallback) {
  return isPolicyRestriction(error)
    ? Object.assign(new ServiceError(status, policyMessage), { code: policyCode })
    : new ServiceError(status, fallback);
}

function conflict(reason,message) {
  const error = new ServiceError(409,message);
  error.conflictReason=reason;
  if (reason==='exchange_denied') {
    error.code='FEISHU_APP_ACCESS_DENIED';
    error.diagnosticCause='PERMISSION_DENIED';
  }
  if (['flow_missing','flow_replaced','expired','app_mismatch'].includes(reason))
    error.code='FEISHU_FLOW_STALE';
  return error;
}

export class FeishuBinding {
  constructor({ command, run, store, registerApp, inspectCLI, installCLI, privateChat = false } = {}) {
    this.store = store; this.scopes = requiredScopes; this.optionalScopes = optionalScopes; this.tenantScopes = requiredTenantScopes;
    this.registration = new FeishuRegistration(this, registerApp, { privateChat });
    this.command = command ?? 'lark-cli';
    this.inspectCLI = inspectCLI ?? (!run ? () => inspectLarkCli(this.command) : undefined);
    if (this.inspectCLI) this.ensureCLI = createBindingCliPreflight(this.command, this.inspectCLI, installCLI,
      (details,error)=>this.store?.telemetry?.cliSetup?.(details,error));
    this.run = run ?? (async (args, options = {}) => (await runLark(this.command, args, { timeout: 15000, maxBuffer: 128 * 1024, ...options })).stdout);
    installFeishuMonitor(this);
  }
  // Restoring a saved application starts real Feishu work (listener and
  // scheduled jobs). A guest opening the workbench never triggers a download.
  restoreCLI(absent = defaultLarkAbsent) {
    if (this.preparingCLI) return this.preparingCLI;
    const app = this.applicationSnapshot();
    if (this.command !== 'lark-cli' || !this.ensureCLI || app.mode !== 'custom' ||
        !app.appId || !app.profile || !absent()) return;
    this.preparingCLI = this.ensureCLI().catch(error => {
      // Keep the binding. Interactive setup may retry after a network failure.
      if (!this.closed) this.store?.runtimeLog?.('feishu.cli.restore_failed', { code: error.code }, 'warn');
    }).finally(() => { this.preparingCLI = undefined; });
    return this.preparingCLI;
  }
  applicationSnapshot() { return this.store?.setting('feishu-application') ?? { mode: 'default' }; }
  async applicationInfo() {
    const app = this.applicationSnapshot();
    if (app.mode === 'custom') return { mode: 'custom', appId: app.appId, hasSecret: true };
    const state = await this.status(app); return { mode: 'default', appId: state.appId ?? '', appName: state.appName ?? '', hasSecret: false };
  }
  async configureApplication(input) {
    const data = applicationSchema.parse(input);
    if (!this.store) throw new ServiceError(503, '当前服务未启用飞书应用配置');
    if (this.registration.busy || this.starting || this.completing || this.configuring) throw new ServiceError(409, '飞书授权或配置正在处理中，请稍后再试');
    this.configuring = true;
    try {
      if (data.mode === 'default') { this.store.saveSetting('feishu-application', { mode: 'default' }); this.clear(); return this.applicationInfo(); }
      const prior = this.applicationSnapshot();
      if (!data.appSecret && prior.mode === 'custom' && prior.appId === data.appId) return this.applicationInfo();
      if (!data.appSecret) throw new ServiceError(400, '首次配置或更换 App ID 时，请填写 App Secret');
      if (this.command === 'lark-cli') await this.ensureCLI?.();
      let profile;
      try { profile = await saveFeishuProfile(this, data.appId, data.appSecret); }
      catch { throw new ServiceError(503, '飞书应用配置失败，请检查应用凭据、Lark CLI 和本机安全存储'); }
      this.store.saveSetting('feishu-application', { mode: 'custom', appId: data.appId, profile }); this.clear(); return this.applicationInfo();
    } finally { this.configuring = false; }
  }
  selectedArgs(args, application = this.applicationSnapshot()) { cliFor(application); return application?.profile ? ['--profile', application.profile, ...args] : args; }
  async json(args, application = this.applicationSnapshot(), options, probe) {
    const verify = args[0] === 'auth' && args[1] === 'status' && args.includes('--verify');
    const raw = await this.run(this.selectedArgs(args, application), verify ? { timeout: feishuVerifyTimeout, ...options } : options);
    if (probe) { probe.cliExitCode = 0; probe.responseKind = 'invalid_json'; }
    const result = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (probe) probe.responseKind = 'valid';
    if (args[0] === 'auth' && args[1] === 'login' && isPolicyRestriction(result)) throw Object.assign(new Error(policyMessage), { code: policyCode });
    return result;
  }

  bindingState(result, application, local = false) {
    const metadata = { ...(result.appId ? { appId: result.appId } : {}), ...(result.identities?.bot?.appName ? { appName: String(result.identities.bot.appName).slice(0, 100) } : {}) };
    const user = result.identities?.user, scopes = new Set((user?.scope ?? '').split(/[ ,]+/));
    const authenticated = user?.available === true && (local || user?.verified === true);
    const missingScopes = requiredScopes.filter(s => !optionalScopes.includes(s) && !scopes.has(s));
    const accountMismatch = authenticated && application.ownerOpenId && user.openId !== application.ownerOpenId;
    if (accountMismatch) return { ...metadata, bound: false, available: true, code:'ACCOUNT_MISMATCH', error: '个人授权账号与扫码绑定应用的账号不一致，请使用同一账号授权，或重新扫码登录并绑定新账号的应用' };
    const bound = authenticated && missingScopes.length === 0;
    const canRepairPrivateChat = bound && !local && this.registration.privateChat && isRegisteredFeishuApplication(application);
    const issue = this.privateChatPermissionIssue;
    const offline = this.privateChatDisconnected;
    const disconnected = canRepairPrivateChat && offline && offline.appId===application.appId &&
      offline.profile===application.profile && offline.ownerOpenId===application.ownerOpenId;
    const missing = result.identities?.bot?.missingScopes;
    const privateChatPermissionMissing = canRepairPrivateChat && (
      (Array.isArray(missing) && missing.includes(privateMessageScope))
      || (issue && issue.appId === application.appId && issue.profile === application.profile && issue.ownerOpenId === application.ownerOpenId)
    );
    return { ...metadata, bound, authenticated, ...(disconnected ? {privateChatDisconnected:true} : {}), ...(privateChatPermissionMissing ? { privateChatPermissionMissing: true } : {}), ...(canRepairPrivateChat ? { canRepairPrivateChat } : {}), importReady:scopes.has('space:document:retrieve'),deletionReady:scopes.has('space:document:delete'), available: true, ...(bound ? { ...(/^ou_[A-Za-z0-9]+$/.test(user.openId ?? '') ? {openId:user.openId} : {}), userName: String(user.userName ?? '飞书用户').slice(0, 100) } : { missingScopes, error: authenticated ? '飞书已登录，但文档与云盘权限不完整，请补充授权后开始调研' : '请绑定飞书并授权文档与云盘访问权限后开始调研' }) };
  }

  async unavailableVerification(application, code, allowDeferred, online) {
    const reason = code === 'TIMEOUT' ? '飞书联网核验超时' : '飞书联网核验暂不可用';
    if (allowDeferred) {
      try {
        const local = await this.json(['auth', 'status', '--json'], application, { timeout: feishuLocalStatusTimeout });
        const user = local?.identities?.user;
        const expectedApp = application.appId || online?.appId;
        const expectedUser = application.ownerOpenId || online?.identities?.user?.openId;
        const key = String(local?.dpopKeyStatus ?? '').toLowerCase();
        if (local?.ok !== false && !(typeof local?.code === 'number' && local.code !== 0)
            && typeof local?.appId === 'string' && /^cli_[A-Za-z0-9]+$/.test(local.appId) && (!expectedApp || local.appId === expectedApp)
            && typeof user?.openId === 'string' && /^ou_[A-Za-z0-9]+$/.test(user.openId) && (!expectedUser || user.openId === expectedUser)
            && user.status === 'ready' && user.available === true && user.tokenStatus === 'valid' && typeof user.scope === 'string'
            && (!key || ['available', 'ready', 'present'].includes(key))
            && classifyFeishuError({ message: `${user.message ?? ''} ${user.hint ?? ''}` }) !== 'LOCAL_KEY_UNAVAILABLE') {
          const state = this.bindingState(local, application, true);
          if (state.bound) return { ...state, verifyDeferred: true, notice: `${reason}，已按本机有效凭据继续。实际飞书操作仍需联网。` };
        }
      } catch { /* A local read failure is not proof of a binding. */ }
    }
    return { bound: false, available: false, code: code === 'TIMEOUT' ? 'FEISHU_CHECK_TIMEOUT' : 'FEISHU_CHECK_NETWORK_ERROR', error: `${reason}，暂时无法确认飞书授权；请检查网络后重试，未更改绑定。` };
  }

  #checks = new Map();
  #blocked = new Map();
  #driveCheck;
  driveAccess(app = this.applicationSnapshot()) {
    const check=this.#driveCheck;
    if (check?.scope === this.#scope(app) && check.until > Date.now()) return check;
  }
  #scope(app) {
    return JSON.stringify([app.mode,app.profile,app.appId,app.ownerOpenId]);
  }
  backgroundPaused(app = this.applicationSnapshot()) {
    const block = this.#blocked.get(this.#scope(app));
    return Boolean(block && Date.now() < block.until);
  }
  // A registered bot can outlive its owner's authorization. Share ongoing checks
  // with the UI, and never substitute a deferred, local-only identity proof.
  async listenerAuthorization(app) {
    const key=this.#scope(app);
    const pending=this.#checks.get(key);
    const result=await (pending?.promise ?? this.status(app,{background:true}));
    // A newer interactive check may have overtaken this background request.
    if (this.#checks.has(key)) return 'deferred';
    const state=this.backgroundPaused(app) ? this.#blocked.get(key).state : result;
    if (state.verifyDeferred) return 'deferred';
    if (state.bound || state.authenticated && !state.code) return 'verified';
    if (state.code===policyCode) return 'policy';
    if (['APP_MISMATCH_OR_MISSING','ACCOUNT_MISMATCH'].includes(state.code)) return 'mismatch';
    if (state.available || state.code==='AUTH_EXPIRED') return 'authorization';
    if (['FEISHU_CHECK_TIMEOUT','FEISHU_CHECK_NETWORK_ERROR'].includes(state.code)) return 'network';
    if (['CLI_NOT_CONFIGURED','LARK_CLI_NOT_FOUND','LARK_CLI_INCOMPATIBLE'].includes(state.code)) return 'cli';
    return 'check_failed';
  }
  // A small in-memory projection for users who cannot open private workspace logs.
  #recentChecks = [];
  recentChecks() { return this.#recentChecks.slice(); }
  #recordCheck(operation, probe, code, started) {
    const at = Date.now();
    const row = { at, operation, code, durationMs: Math.max(0, at-started), responseKind:probe.responseKind };
    if (Number.isInteger(probe.cliExitCode) && probe.cliExitCode>=0 && probe.cliExitCode<=255) row.cliExitCode=probe.cliExitCode;
    this.#recentChecks.unshift(row);
    this.#recentChecks.length = Math.min(12, this.#recentChecks.length);
    return row;
  }
  async status(application = this.applicationSnapshot(), { allowDeferred = true, background = false, operation, lateProof=false, bindingDetails } = {}) {
    if (this.preparingCLI) await this.preparingCLI;
    // Only share concurrent background probes. Interactive checks and QR
    // confirmation always bypass the pause and can immediately lift it.
    const key = this.#scope(application);
    if (background && this.backgroundPaused(application)) return this.#blocked.get(key).state;
    const pending = this.#checks.get(key);
    if (background && pending?.background) return pending.promise;
    const started = Date.now(), probe = { responseKind:'no_output' };
    const promise = this.#verify(application,background ? false : allowDeferred,probe,lateProof);
    const check = { promise, background };
    this.#checks.set(key,check);
    try {
      const state = await promise;
      if (bindingDetails && probe.policySource) bindingDetails.policySource=probe.policySource;
      if (!background && ['binding_status','binding_start','binding_complete'].includes(operation)) {
        const code = state.code ?? (state.verifyDeferred ? 'FEISHU_VERIFY_DEFERRED' : state.bound ? 'OK' :
          state.authenticated ? 'SCOPE_MISSING' : 'USER_AUTH_REQUIRED');
        const row = this.#recordCheck(operation, probe, code, started);
        if (operation==='binding_status' && this.#checks.get(key)===check && !state.verifyDeferred)
          this.store?.telemetry?.bindingCheck?.(key,{...row,policySource:probe.policySource,initialSetup:code==='LARK_CLI_NOT_FOUND' && this.command==='lark-cli' &&
            !application?.ownerOpenId && Boolean(this.ensureCLI) && defaultLarkAbsent()},state.available===false,state.bound);
      }
      if (this.#checks.get(key) === check) {
        this.#driveCheck = state.bound && !state.verifyDeferred
          ? {scope:key,importReady:state.importReady,until:Date.now()+60_000} : undefined;
        const previous = this.#blocked.get(key);
        if (state.bound && !state.verifyDeferred) {
          if (previous?.reported) this.store?.telemetry?.authorization?.(key,true);
          this.#blocked.delete(key);
          if (this.flow?.policyUntil && this.#scope(this.flow.application)===key) delete this.flow.policyUntil;
          if (previous) this.onNotificationReady?.();
        } else if (!state.bound && (state.available || state.code === policyCode)) {
          this.#blocked.set(key,{state,until:Date.now()+60_000,reported:previous?.reported});
        }
      }
      return state;
    } finally {
      if (this.#checks.get(key) === check) this.#checks.delete(key);
    }
  }
  async #verify(application, allowDeferred, probe,lateProof) {
    try {
      const result = await this.json(['auth', 'status', '--json', '--verify'], application, lateProof?{timeout:5000}:undefined, probe);
      probe.policySource=bindingRestrictionSource(result);
      if (probe.policySource) {
        probe.responseKind='rejected';
        if (probe.policySource==='bot') {
          // Only offer a new QR for a known named app. This is never proof of login.
          const user=result.identities.user;
          const eligible=isRegisteredFeishuApplication(application) && result.appId===application.appId &&
            result.ok!==false && Number(result.code ?? 0)===0 && !result.error && !result.verifyError &&
            !['error','verify_failed'].includes(user?.status) && !user?.error &&
            (!user?.openId || user.openId===application.ownerOpenId);
          return {bound:false,available:false,code:policyCode,policySource:'bot',error:botPolicyMessage,
            ...(eligible ? {canAuthorizePersonal:true,appId:application.appId} : {})};
        }
        return { bound: false, available: false, code: policyCode, error: policyMessage };
      }
      if (result?.ok === false || (typeof result?.code === 'number' && result.code !== 0)) {
        probe.responseKind='rejected';
        throw new Error('auth status rejected', { cause: result.error });
      }
      if (!result?.identities || typeof result.identities !== 'object' || Array.isArray(result.identities)) {
        probe.responseKind='invalid_schema';
        throw new Error('invalid auth status');
      }
      if (application.appId && result.appId !== application.appId) {
        if (!result.appId) { probe.responseKind='invalid_schema'; throw new Error('invalid application identity'); }
        return { bound: false, available: true, code: 'APP_MISMATCH_OR_MISSING', appId: application.appId, error: 'Lark CLI 返回的应用与所选应用不一致，请重新配置，未使用默认应用代替' };
      }
      const user = result.identities.user;
      // Some CLI versions report network failure in a successful JSON response.
      if (user?.status === 'verify_failed' || (result.identity === 'user' && !user?.status && result.verifyError)) {
        const code = verificationTransportCode({ message: user?.message, cause: { message: result.verifyError } });
        if (code) return this.unavailableVerification(application, code, allowDeferred, result);
      }
      if (['verify_failed', 'error'].includes(user?.status) || (result.identity === 'user' && !user?.status && result.verifyError)) {
        return { appId: result.appId, bound: false, available: false, code: 'FEISHU_USER_CHECK_FAILED', error: '暂时无法核实飞书个人授权；请检查网络和本机凭据存储后重新检查，未更改绑定' };
      }
      return this.bindingState(result, application);
    } catch (error) {
      if (probe.cliExitCode===undefined) {
        probe.cliExitCode=error.code;
        const output = error.stderr?.trim?.() || error.stdout;
        if (output) {
          try { JSON.parse(output); probe.responseKind='rejected'; }
          catch { probe.responseKind='invalid_json'; }
        }
      }
      if (isPolicyRestriction(error)) {
        probe.policySource='cli';
        return { bound: false, available: false, code: policyCode, error: policyMessage };
      }
      // A pristine official CLI exits 3 with this structured config error. It
      // needs application registration, not CLI repair or a profile fallback.
      if (error.code === 3) {
        let response; try { response = JSON.parse(error.stderr?.trim() || error.stdout); } catch {}
        if (response?.ok === false && response.error?.type === 'config' && response.error?.subtype === 'not_configured') {
          if (application?.mode === 'default' && !application.profile && !application.appId && !application.ownerOpenId) return { bound: false, available: true, error: '尚未配置飞书应用，请开始扫码绑定' };
          if (application?.mode === 'custom' && application.appId) return { bound: false, available: true, code: 'APP_MISMATCH_OR_MISSING', appId: application.appId, error: '未找到所选应用的本机配置；原应用未更换，请确认后重新配置' };
        }
      }
      const transientCode = verificationTransportCode(error);
      if (transientCode) return this.unavailableVerification(application, transientCode, allowDeferred);
      const cause = classifyFeishuError(error);
      const code = error.code === 'ENOENT' ? 'LARK_CLI_NOT_FOUND' :
        probe.cliExitCode===0 && probe.responseKind==='invalid_json' ? 'INVALID_JSON' :
        probe.responseKind==='invalid_schema' ? 'CLI_INVALID_RESPONSE' :
        probe.responseKind==='rejected' && cause==='UNKNOWN_ERROR' ? 'CLI_REJECTED' : cause;
      const advice = {
        ...loginAdvice,
        LARK_CLI_NOT_FOUND:'未找到飞书 CLI，请重新检查绑定以准备飞书环境',
        LOCAL_KEY_UNAVAILABLE:'本机凭据存储暂不可用，请解锁系统钥匙串或检查 Windows 凭据，再重新检查绑定。',
        LOCAL_STORAGE_DENIED:'飞书 CLI 无法访问本机配置，请检查当前用户的目录读写权限后重试。',
        PROFILE_CONFLICT:'飞书应用已在其他配置中使用，请核对当前选择的账号和应用。',
        CLI_REJECTED:'飞书授权检查未通过。请查看连接诊断中的退出码，核对当前飞书应用和登录状态后重试。',
        CLI_NOT_FOUND:'无法找到飞书所需的命令或配置。请先检查运行环境和当前应用设置。',
        INVALID_JSON:'飞书授权检查返回的内容无法解析。请重新检查绑定，若仍失败，请查看连接诊断并检查飞书 CLI 版本。',
        CLI_INVALID_RESPONSE:'飞书授权检查缺少有效的身份信息。请检查飞书 CLI 版本，再重新检查绑定。',
        REMOTE_SERVICE_ERROR:'飞书服务暂时异常，请稍后重新检查绑定。',
        AUTH_EXPIRED:'飞书授权已过期，请重新扫码授权。',
        CANCELLED:'授权检查已取消，请重新检查绑定。',
      };
      return { bound: false, available: false, code, error: advice[code] ?? '无法检查飞书授权。请重新检查绑定，若仍失败，请查看连接诊断并反馈错误码。' };
    }
  }
  async requireBound(application = this.applicationSnapshot(), options) {
    const state = await this.status(application, options);
    // An abandoned application-registration QR must not block work that already
    // has a valid user token. Only report it when the binding is really absent.
    if (state.bound) return state;
    if (options?.background) {
      const key = this.#scope(application), block = this.#blocked.get(key);
      if (block && !block.reported) {
        block.reported = true;
        const reason = state.code ?? (state.authenticated ? 'SCOPE_MISSING' :
          state.error?.includes('不一致') ? 'ACCOUNT_MISMATCH' : 'USER_AUTH_REQUIRED');
        this.store?.telemetry?.authorization?.(key,false,reason);
      }
    }
    if (this.registration.busy) throw new ServiceError(428, '飞书应用绑定二维码仍在等待扫码，请完成扫码或取消该窗口后再启动调研');
    const error = new ServiceError(428, state.error ?? '请先完成扫码登录和应用绑定，再启动调研');
    if (state.policySource==='bot') error.policySource='bot';
    if ([policyCode,'FEISHU_CHECK_TIMEOUT','FEISHU_CHECK_NETWORK_ERROR'].includes(state.code)) error.code = state.code;
    if (!options?.background) error.diagnosticCause = state.code ?? (state.error?.includes('账号不一致')
      ? 'ACCOUNT_MISMATCH' : state.authenticated ? 'SCOPE_MISSING' : 'USER_AUTH_REQUIRED');
    throw error;
  }
  async start({ rebind = false } = {}) {
    if (this.registration.busy || this.configuring) throw conflict('setup_busy','飞书应用配置正在处理中，请稍后再试');
    if (this.completing) {
      // Only share the pending result for the same, non-replacement request.
      if (!rebind && this.flow && !this.flow.rebind &&
          this.#scope(this.flow.application)===this.#scope(this.applicationSnapshot())) return this.completing;
      throw conflict('confirmation_busy','授权确认正在处理中，请稍后再重新绑定');
    }
    if (this.starting) {
      if (this.startingRebind !== rebind) throw conflict('qr_busy','授权二维码正在生成，请稍后再试');
      return this.starting;
    }
    // A second click in the same scope cannot fix an explicit policy denial.
    // Keep manual status checks, account switches and completion live.
    if (!rebind) {
      const scope=this.#scope(this.applicationSnapshot());
      const blocked=this.#blocked.get(scope);
      if ((blocked?.state.code===policyCode && blocked.until>Date.now()) ||
          (this.flow?.policyUntil>Date.now() && this.#scope(this.flow.application)===scope)) {
        this.store?.telemetry?.policyBlocked?.();
        if (blocked?.state.policySource==='bot' && blocked.until>Date.now())
          throw Object.assign(new ServiceError(503,botPolicyMessage),{code:policyCode,policySource:'bot'});
        throw Object.assign(new ServiceError(503,policyMessage),{code:policyCode});
      }
    }
    this.startingRebind = rebind;
    this.starting = this.startOnce(rebind).finally(() => { this.starting = null; }); return this.starting;
  }
  async startOnce(rebind = false) {
    let application, state;
    const begin=()=>this.registration.takeBinding(application?.appId) ?? this.store?.telemetry?.binding?.('feishu',rebind);
    const details={ step:'cli_check', retried:false };
    const started=Date.now();
    try {
      if (this.ensureCLI) await this.ensureCLI();
      details.cliMs=Date.now()-started;
      application = this.applicationSnapshot();
      details.step='identity_check';
      state = await this.status(application,{operation:'binding_start',bindingDetails:details});
      // Retry only a fast transport failure. Never retry policy, credential or identity problems.
      if (!state.available && ['FEISHU_CHECK_TIMEOUT','FEISHU_CHECK_NETWORK_ERROR'].includes(state.code)
          && Date.now()-started < 4000) {
        details.retried=true;
        state=await this.status(application,{allowDeferred:false,operation:'binding_start',bindingDetails:details});
      }
    } catch (error) {
      if (details.step==='cli_check') details.cliMs=Date.now()-started;
      else details.identityMs=Date.now()-started-details.cliMs;
      begin()?.('failed','setup',{...details,reason:error.code});
      throw error;
    }
    details.identityMs=Date.now()-started-details.cliMs;
    if (state.bound && !rebind) {
      this.registration.takeBinding(application?.appId)?.('success','confirmed',details);
      return state;
    }
    if (rebind && state.canAuthorizePersonal && state.policySource==='bot' &&
        this.#scope(application)===this.#scope(this.applicationSnapshot())) {
      details.personalContinuation=true;
      state={...state,available:true};
    }
    if (!state.available || state.code === 'APP_MISMATCH_OR_MISSING')
      begin()?.('failed','setup',{...details,reason:state.code});
    if (!state.available) throw Object.assign(new ServiceError(503, state.error), { code: state.code,policySource:state.policySource });
    if (state.code === 'APP_MISMATCH_OR_MISSING') throw conflict('app_mismatch',state.error);
    if (!rebind && this.flow && this.flow.expires > Date.now()) return this.publicFlow();
    this.clear();
    const finish = begin();
    const loginAt=Date.now();
    try {
      details.step='login_start';
      const raw = await this.json(['auth', 'login', '--scope', requiredScopes.join(' '), '--no-wait', '--json'], application);
      const data = raw.data ?? raw;
      const url = data.verification_uri_complete ?? data.verification_url ?? data.verification_uri;
      if (!agentDeliverySchema.safeParse({ status: 'awaiting_authorization', authorizationUrl: url }).success || typeof data.device_code !== 'string' || !data.device_code) throw new Error('invalid flow');
      const expiresIn = Number(data.expires_in ?? 600); if (!Number.isFinite(expiresIn) || expiresIn <= 0) throw new Error('invalid expiry');
      details.loginMs=Date.now()-loginAt;
      details.step='qr_render';
      const directory = mkdtempSync(resolve(tmpdir(), 'research-feishu-binding-')), qrPath = resolve(directory, 'qrcode.png');
      this.flow = { id: randomUUID(), deviceCode: data.device_code, url, rebind, application, appId: state.appId ?? application.appId, appName: state.appName, expires: Date.now() + Math.min(expiresIn, 1800) * 1000, directory, qrPath };
      this.flow.details = details;
      this.flow.previouslyBound = state.bound;
      this.flow.confirmation=finish?.confirmation;
      this.flow.finish = (outcome,phase)=>finish?.(outcome,phase,details);
      observeFlow(this.store,this.flow);
      const flow = this.flow;
      details.renderer = await renderFeishuQr(this,flow,this.selectedArgs(['auth', 'qrcode', url, '--output', './qrcode.png'], application));
      details.qrAt=Date.now();
      details.renderMs=details.qrAt-loginAt-details.loginMs;
      details.step='await_scan';
      if (finish) flow.timeout = setTimeout(() => {
        if (this.flow === flow && !this.completing) this.finishExpired(flow);
      }, Math.max(0,flow.expires-Date.now())).unref();
      return this.publicFlow();
    } catch (error) {
      if (details.step==='qr_render') details.renderMs=Date.now()-loginAt-details.loginMs;
      else details.loginMs=Date.now()-loginAt;
      details.reason = classifyFeishuError(error);
      finish?.('failed','qr',details);
      this.clear();
      if (details.step === 'login_start' && loginAdvice[details.reason]) {
        throw Object.assign(new ServiceError(503, loginAdvice[details.reason]), {code:details.reason});
      }
      throw bindingFailure(error,503,details.step==='qr_render'
        ? '飞书二维码生成失败，请检查本机临时目录写入权限和 Lark CLI，原绑定已保留。'
        : '无法发起飞书绑定，请检查 lark-cli 应用配置与网络后重试');
    }
  }
  publicFlow() { return { bound: false, rebind: this.flow.rebind, appId: this.flow.appId, appName: this.flow.appName, flowId: this.flow.id, authorizationUrl: this.flow.url, expiresAt: new Date(this.flow.expires).toISOString() }; }
  qr(id) {
    if (!this.flow || id !== this.flow.id || this.flow.expires <= Date.now()) throw new ServiceError(404, '授权二维码已失效，请重新绑定飞书');
    let bytes; try { bytes = this.flow.qrBytes ?? readFileSync(this.flow.qrPath); } catch { throw new ServiceError(404, '二维码尚不可用，请重试'); }
    if (bytes.length > 1024 * 1024 || !bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) throw new ServiceError(404, '二维码格式无效'); return bytes;
  }
  #assertCurrent(flow, state) {
    if (this.flow !== flow) throw conflict('flow_replaced','授权流程已变化，请使用最新的个人授权二维码');
    if (state?.code==='APP_MISMATCH_OR_MISSING' || (state?.bound && flow.appId && state.appId!==flow.appId)) {
      flow.details.reason='APP_MISMATCH_OR_MISSING';
      throw conflict('app_mismatch','授权应用已发生变化，请重新扫码，未完成绑定');
    }
  }
  async #checkAfterTimeout(flow,kind='manual') {
    this.#assertCurrent(flow);
    if (flow.expires<=Date.now()) throw conflict('expired','授权已过期，请重新获取个人授权二维码');
    const {details}=flow;
    details.timeoutProof='unverified';
    details.rechecks++;
    const start=Date.now();
    // A timed-out exchange might already have written the token. A previous
    // session, a different profile or offline credentials cannot prove this.
    let state;
    try { state=await this.status(flow.application,{allowDeferred:false,operation:'binding_complete',lateProof:kind==='late'}); }
    finally { details.recheckMs+=Date.now()-start; }
    this.#assertCurrent(flow,state);
    if (flow.expires<=Date.now()) throw conflict('expired','授权已过期，请重新获取个人授权二维码');
    if (this.#scope(flow.application)!==this.#scope(this.applicationSnapshot())) {
      flow.details.reason='APP_MISMATCH_OR_MISSING';
      throw conflict('app_mismatch','当前应用已切换，无法自动确认之前的授权，请重新扫码');
    }
    if (state.bound && !flow.previouslyBound && flow.appId && state.appId===flow.appId && state.openId) {
      details.timeoutProof=kind;
      flow.details.timeoutRecovered=true;
      return state;
    }
    if (state.available===false || state.code==='ACCOUNT_MISMATCH') {
      flow.details.reason=state.code ?? 'ACCOUNT_MISMATCH';
      const failure=new ServiceError(428,state.error);
      failure.policySource=state.policySource;
      failure.code=state.code===policyCode ? policyCode : 'FEISHU_CONFIRM_RECHECK';
      throw failure;
    }
    details.timeoutProof='pending';
    // Only retry an inconclusive online read for a new binding. Never replay the device code.
    const late=kind==='delayed' && details.recheckMs<5000;
    const wait=late?3000:1000, budget=late?5000:feishuVerifyTimeout;
    if ((kind==='immediate' || late) && !flow.rebind && !flow.previouslyBound && flow.appId &&
        !state.authenticated && !state.code && flow.expires-Date.now()>budget+wait+500) {
      await new Promise(resolve=>setTimeout(resolve,wait));
      this.#assertCurrent(flow);
      if (this.#scope(flow.application)!==this.#scope(this.applicationSnapshot()))
        throw conflict('app_mismatch','当前应用已切换，无法自动确认之前的授权，请重新扫码');
      if (flow.expires-Date.now()>budget) return this.#checkAfterTimeout(flow,late?'late':'delayed');
    }
  }
  async #exchange(flow) {
    const details=flow.details;
    details.step='login_confirm';
    // Only a new explicit confirmation can retry the exchange. Check for a
    // late result first so we do not replay an already consumed device code.
    if (flow.uncertain) {
      const recovered=await this.#checkAfterTimeout(flow);
      if (recovered) return recovered;
    }
    const remaining=flow.expires-Date.now();
    if (remaining<=0) throw conflict('expired','授权已过期，请重新获取个人授权二维码');
    const started=Date.now(), probe={responseKind:'no_output'};
    details.confirmAttempts=(details.confirmAttempts ?? 0)+1;
    try {
      const value=await this.json(['auth','login','--device-code',flow.deviceCode,'--json'],flow.application,
        {timeout:Math.min(remaining,feishuConfirmTimeout)},probe);
      details.exchangeMs=Date.now()-started;
      if (value?.ok===false || value?.success===false || (typeof value?.code==='number' && value.code!==0)) {
        probe.responseKind='rejected';
        throw Object.assign(new Error('authorization rejected'),{stdout:JSON.stringify(value)});
      }
      flow.verifying=true;
    } catch (error) {
      details.exchangeMs=Date.now()-started;
      const pending=/\bauthorization_pending\b/i.test([error.code,error.message,error.stderr,error.stdout].join(' '));
      const reason=pending && !isPolicyRestriction(error) ? 'AUTHORIZATION_PENDING' : classifyFeishuError(error);
      details.reason=reason;
      probe.cliExitCode ??= error.code;
      this.#recordCheck('login_confirm',probe,reason,started);
      if (reason==='TIMEOUT') {
        flow.uncertain=true;
        details.firstTimeoutAt ??= Date.now();
        details.exchangeTimeouts=(details.exchangeTimeouts ?? 0)+1;
        const recovered=await this.#checkAfterTimeout(flow,'immediate');
        if (recovered) return recovered;
      }
      if (reason===policyCode) {
        const failure=bindingFailure(error,409,policyMessage);
        failure.conflictReason='policy_restricted';
        throw failure;
      }
      if (flow.expires<=Date.now() || reason==='AUTH_EXPIRED') throw conflict('expired','授权已过期，请重新获取个人授权二维码');
      if (reason==='PERMISSION_DENIED') throw conflict('exchange_denied','当前账号没有应用权限，请检查飞书应用可用范围或更换应用');
      if (reason==='TIMEOUT' || pending) {
        const failure=conflict(reason==='TIMEOUT'?'exchange_timeout':'exchange_pending',
          reason==='TIMEOUT' ? '确认超时，尚未核实本次授权。请在飞书完成授权后再次确认，无需重新扫码。' :
          '正在等待飞书授权。请在手机上完成授权后再次确认。');
        failure.code=reason==='TIMEOUT' ? 'FEISHU_CONFIRM_TIMEOUT' : 'FEISHU_CONFIRM_PENDING';
        throw failure;
      }
      throw conflict('exchange_failed','尚未完成授权，请先用有应用权限的飞书账号扫码授权，再点击“我已授权”');
    }
  }
  async complete(id) {
    if (!this.flow) throw conflict('flow_missing','授权已过期，请重新检查绑定状态或获取新二维码');
    if (this.flow.id !== id) throw conflict('flow_replaced','此二维码已过期，请使用最新的个人授权二维码');
    if (this.completing) return this.completing;
    if (this.flow.expires <= Date.now()) throw conflict('expired','授权已过期，请重新获取个人授权二维码');
    const flow = this.flow;
    if (flow.policyUntil>Date.now()) {
      this.store?.telemetry?.policyBlocked?.();
      if (flow.details.policySource==='bot')
        throw Object.assign(conflict('policy_restricted',botPolicyMessage),{code:policyCode,policySource:'bot'});
      throw Object.assign(conflict('policy_restricted',policyMessage),{code:policyCode});
    }
    const started=Date.now(), details=flow.details;
    Object.assign(details,{exchangeMs:undefined,rechecks:0,recheckMs:0,timeoutProof:undefined});
    details.waitMs ??= started-details.qrAt;
    details.checks=(details.checks ?? 0)+1;
    const verifying=flow.verifying;
    let proofAt;
    this.completing = (async () => {
      this.#assertCurrent(flow);
      // A successful device-code exchange is single-use. Retry online proof separately.
      const recovered = flow.verifying ? null : await this.#exchange(flow);
      proofAt=Date.now();
      flow.details.step='identity_confirm';
      // Confirming a newly authorized identity still requires online proof.
      const state = recovered ?? await this.requireBound(flow.application, { allowDeferred:false, operation:'binding_complete' }).catch(error=>{
        flow.details.reason=error.diagnosticCause ?? error.code ?? 'FEISHU_USER_CHECK_FAILED';
        throw error;
      });
      delete flow.details.reason;
      this.#assertCurrent(flow,state);
      if (details.firstTimeoutAt!=null) {
        details.recoveryMethod=recovered ? details.timeoutProof : 'manual_exchange';
        details.recoveryMs=Date.now()-details.firstTimeoutAt;
      }
      this.store?.telemetry?.bindingCheck?.(this.#scope(flow.application),{},false,true,true);
      recordTrace(this.store,'feishu.authorization.confirmed',{phase:'personal_authorization',status:'completed',appId:state.appId,flowId:flow.id});
      details.driveReady=state.importReady;
      this.clear('success');
      return state;
    })().then(state=>{
      flow.confirmation?.('success',details,started,proofAt,verifying);
      return state;
    },error=>{
      const result=error.code===policyCode ? 'policy' :
        error.code==='FEISHU_APP_ACCESS_DENIED' ? 'denied' :
        error.code==='FEISHU_CONFIRM_TIMEOUT' ? 'timeout' :
        error.code==='FEISHU_CONFIRM_PENDING' ? 'pending' :
        error.code==='FEISHU_CONFIRM_RECHECK' ? 'recheck' :
        error.code==='FEISHU_FLOW_STALE' ? 'stale' : 'failed';
      // A denied QR may be for a replacement account. Never apply its
      // policy result to the active listener or another QR.
      if (result==='policy') {
        flow.policyUntil=Date.now()+60_000;
        flow.details.policySource=error.policySource;
      }
      flow.confirmation?.(result,details,started,proofAt,verifying);
      throw error;
    }).finally(() => {
      this.completing = null;
      if (flow.expires <= Date.now()) this.finishExpired(flow);
    }); return this.completing;
  }
  finishExpired(flow) {
    if (flow.verifying) flow.finish?.('failed','verification');
    else flow.finish?.('expired','authorization');
  }
  clear(outcome='cancelled') {
    if (!this.flow) return;
    clearTimeout(this.flow.timeout);
    const expired = outcome!=='success' && this.flow.expires<=Date.now();
    if (expired || (outcome!=='success' && this.flow.verifying)) this.finishExpired(this.flow);
    else this.flow.finish?.(outcome,outcome==='success'?'confirmed':'authorization');
    rmSync(this.flow.directory, { recursive: true, force: true });
    this.flow = null;
  }
  close() { this.closed = true; this.registration.close(); this.clear('interrupted'); }
}
