import { renderFeishuQr } from './feishu-qr.mjs';
import { hasBindingRestriction, isPolicyRestriction, policyCode, policyMessage } from './feishu-policy.mjs';
import { observeFlow, recordTrace } from './connection-trace.mjs';
import { FeishuRegistration } from './feishu-registration.mjs';
import { installFeishuMonitor, classifyFeishuError, verificationTransportCode } from './feishu-monitor.mjs';
import { feishuVerifyTimeout, feishuLocalStatusTimeout } from './feishu-status-timeouts.mjs';
import { saveFeishuProfile } from './feishu-profile.mjs';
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
function bindingFailure(error, status, fallback) {
  return isPolicyRestriction(error)
    ? Object.assign(new ServiceError(status, policyMessage), { code: policyCode })
    : new ServiceError(status, fallback);
}

function conflict(reason,message) {
  const error = new ServiceError(409,message);
  error.conflictReason=reason;
  if (['flow_missing','flow_replaced','expired','app_mismatch'].includes(reason))
    error.code='FEISHU_FLOW_STALE';
  return error;
}

export class FeishuBinding {
  constructor({ command, run, store, registerApp, inspectCLI, installCLI, privateChat = false } = {}) {
    this.store = store; this.scopes = requiredScopes; this.optionalScopes = optionalScopes; this.tenantScopes = requiredTenantScopes;
    this.registration = new FeishuRegistration(this, registerApp, { privateChat });
    this.command = command ?? 'lark-cli'; // Resolve the user bin at launch time, including after install.
    this.inspectCLI = inspectCLI ?? (!run ? () => inspectLarkCli(this.command) : undefined);
    if (this.inspectCLI) this.ensureCLI = createBindingCliPreflight(this.command, this.inspectCLI, installCLI);
    this.run = run ?? (async (args, options = {}) => (await runLark(this.command, args, { timeout: 15000, maxBuffer: 128 * 1024, ...options })).stdout);
    installFeishuMonitor(this);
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
      let profile;
      try { profile = await saveFeishuProfile(this, data.appId, data.appSecret); }
      catch { throw new ServiceError(503, '飞书应用配置失败，请检查应用凭据、Lark CLI 和本机安全存储'); }
      this.store.saveSetting('feishu-application', { mode: 'custom', appId: data.appId, profile }); this.clear(); return this.applicationInfo();
    } finally { this.configuring = false; }
  }
  selectedArgs(args, application = this.applicationSnapshot()) { cliFor(application); return application?.profile ? ['--profile', application.profile, ...args] : args; }
  async json(args, application = this.applicationSnapshot(), options) {
    const verify = args[0] === 'auth' && args[1] === 'status' && args.includes('--verify');
    const raw = await this.run(this.selectedArgs(args, application), verify ? { timeout: feishuVerifyTimeout, ...options } : options);
    const result = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (args[0] === 'auth' && args[1] === 'login' && isPolicyRestriction(result)) throw Object.assign(new Error(policyMessage), { code: policyCode });
    return result;
  }

  bindingState(result, application, local = false) {
    const metadata = { ...(result.appId ? { appId: result.appId } : {}), ...(result.identities?.bot?.appName ? { appName: String(result.identities.bot.appName).slice(0, 100) } : {}) };
    const user = result.identities?.user, scopes = new Set((user?.scope ?? '').split(/[ ,]+/));
    const authenticated = user?.available === true && (local || user?.verified === true);
    const missingScopes = requiredScopes.filter(s => !optionalScopes.includes(s) && !scopes.has(s));
    const accountMismatch = authenticated && application.ownerOpenId && user.openId !== application.ownerOpenId;
    if (accountMismatch) return { ...metadata, bound: false, available: true, error: '个人授权账号与扫码绑定应用的账号不一致，请使用同一账号授权，或重新扫码登录并绑定新账号的应用' };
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
  #scope(app) {
    return JSON.stringify([app.mode,app.profile,app.appId,app.ownerOpenId]);
  }
  backgroundPaused(app = this.applicationSnapshot()) {
    const block = this.#blocked.get(this.#scope(app));
    return Boolean(block && Date.now() < block.until);
  }
  async status(application = this.applicationSnapshot(), { allowDeferred = true, background = false } = {}) {
    // Only share concurrent background probes. Interactive checks and QR
    // confirmation always bypass the pause and can immediately lift it.
    const key = this.#scope(application);
    if (background && this.backgroundPaused(application)) return this.#blocked.get(key).state;
    const pending = this.#checks.get(key);
    if (background && pending?.background) return pending.promise;
    const promise = this.#verify(application,background ? false : allowDeferred);
    const check = { promise, background };
    this.#checks.set(key,check);
    try {
      const state = await promise;
      if (this.#checks.get(key) === check) {
        const previous = this.#blocked.get(key);
        if (state.bound && !state.verifyDeferred) {
          if (previous?.reported) this.store?.telemetry?.authorization?.(key,true);
          this.#blocked.delete(key);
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
  async #verify(application, allowDeferred) {
    try {
      const result = await this.json(['auth', 'status', '--json', '--verify'], application);
      if (hasBindingRestriction(result)) {
        return { bound: false, available: false, code: policyCode, error: policyMessage };
      }
      if (result?.ok === false || (typeof result?.code === 'number' && result.code !== 0) || !result?.identities || typeof result.identities !== 'object' || Array.isArray(result.identities)) throw new Error('invalid auth status');
      if (application.appId && result.appId !== application.appId) {
        if (!result.appId) throw new Error('invalid application identity');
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
      if (isPolicyRestriction(error)) return { bound: false, available: false, code: policyCode, error: policyMessage };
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
      const code = error.code === 'ENOENT' ? 'LARK_CLI_NOT_FOUND' : classifyFeishuError(error);
      const advice = {
        LARK_CLI_NOT_FOUND:'未找到飞书 CLI，请先检查飞书环境并安装或修复 CLI',
        LOCAL_KEY_UNAVAILABLE:'本机凭据存储暂不可用，请解锁系统钥匙串或检查 Windows 凭据，再重新检查绑定。',
        LOCAL_STORAGE_DENIED:'飞书 CLI 无法访问本机配置，请检查当前用户的目录读写权限后重试。',
        PROFILE_CONFLICT:'飞书应用已在其他配置中使用，请核对当前选择的账号和应用。',
        PERMISSION_DENIED:'飞书拒绝访问，请确认扫码账号有当前应用的使用权限。',
      };
      return { bound: false, available: false, code, error: advice[code] ?? '无法检查飞书授权，请查看连接日志后重试；不要将此错误直接当作未安装 CLI' };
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
    if ([policyCode,'FEISHU_CHECK_TIMEOUT','FEISHU_CHECK_NETWORK_ERROR'].includes(state.code)) error.code = state.code;
    if (!options?.background) error.diagnosticCause = state.code ?? (state.error?.includes('账号不一致')
      ? 'ACCOUNT_MISMATCH' : state.authenticated ? 'SCOPE_MISSING' : 'USER_AUTH_REQUIRED');
    throw error;
  }
  async start({ rebind = false } = {}) {
    if (this.registration.busy || this.configuring) throw conflict('setup_busy','飞书应用配置正在处理中，请稍后再试');
    if (this.completing) throw conflict('confirmation_busy','授权确认正在处理中，请稍后再重新绑定');
    if (this.starting) {
      if (this.startingRebind !== rebind) throw conflict('qr_busy','授权二维码正在生成，请稍后再试');
      return this.starting;
    }
    this.startingRebind = rebind;
    this.starting = this.startOnce(rebind).finally(() => { this.starting = null; }); return this.starting;
  }
  async startOnce(rebind = false) {
    let application, state;
    const details={ step:'cli_check', retried:false };
    const started=Date.now();
    try {
      if (this.ensureCLI) await this.ensureCLI();
      application = this.applicationSnapshot();
      details.step='identity_check';
      state = await this.status(application);
      // Retry only a fast transport failure. Never retry policy, credential or identity problems.
      if (!state.available && ['FEISHU_CHECK_TIMEOUT','FEISHU_CHECK_NETWORK_ERROR'].includes(state.code)
          && Date.now()-started < 4000) {
        details.retried=true;
        state=await this.status(application,{allowDeferred:false});
      }
    } catch (error) {
      this.store?.telemetry?.binding?.('feishu',rebind)?.('failed','setup',{...details,reason:error.code});
      throw error;
    }
    if (state.bound && !rebind) return state;
    if (!state.available || state.code === 'APP_MISMATCH_OR_MISSING')
      this.store?.telemetry?.binding?.('feishu',rebind)?.('failed','setup',{...details,reason:state.code});
    if (!state.available) throw Object.assign(new ServiceError(503, state.error), { code: state.code });
    if (state.code === 'APP_MISMATCH_OR_MISSING') throw conflict('app_mismatch',state.error);
    if (!rebind && this.flow && this.flow.expires > Date.now()) return this.publicFlow();
    this.clear();
    const finish = this.store?.telemetry?.binding?.('feishu',rebind);
    try {
      details.step='login_start';
      const raw = await this.json(['auth', 'login', '--scope', requiredScopes.join(' '), '--no-wait', '--json'], application);
      const data = raw.data ?? raw;
      const url = data.verification_uri_complete ?? data.verification_url ?? data.verification_uri;
      if (!agentDeliverySchema.safeParse({ status: 'awaiting_authorization', authorizationUrl: url }).success || typeof data.device_code !== 'string' || !data.device_code) throw new Error('invalid flow');
      const expiresIn = Number(data.expires_in ?? 600); if (!Number.isFinite(expiresIn) || expiresIn <= 0) throw new Error('invalid expiry');
      details.step='qr_render';
      const directory = mkdtempSync(resolve(tmpdir(), 'research-feishu-binding-')), qrPath = resolve(directory, 'qrcode.png');
      this.flow = { id: randomUUID(), deviceCode: data.device_code, url, rebind, application, appId: state.appId ?? application.appId, appName: state.appName, expires: Date.now() + Math.min(expiresIn, 1800) * 1000, directory, qrPath };
      this.flow.details = details;
      this.flow.finish = (outcome,phase)=>finish?.(outcome,phase,details);
      observeFlow(this.store,this.flow);
      const flow = this.flow;
      details.renderer = await renderFeishuQr(this,flow,this.selectedArgs(['auth', 'qrcode', url, '--output', './qrcode.png'], application));
      details.step='await_scan';
      if (finish) flow.timeout = setTimeout(() => {
        if (this.flow === flow && !this.completing) this.finishExpired(flow);
      }, Math.max(0,flow.expires-Date.now())).unref();
      return this.publicFlow();
    } catch (error) {
      details.reason = classifyFeishuError(error);
      finish?.('failed','qr',details);
      this.clear();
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
  async complete(id) {
    if (!this.flow) throw conflict('flow_missing','授权已过期，请重新检查绑定状态或获取新二维码');
    if (this.flow.id !== id) throw conflict('flow_replaced','此二维码已过期，请使用最新的个人授权二维码');
    if (this.flow.expires <= Date.now()) throw conflict('expired','授权已过期，请重新获取个人授权二维码');
    if (this.completing) return this.completing;
    const flow = this.flow;
    this.completing = (async () => {
      // A successful device-code exchange is single-use. Retry online proof separately.
      if (!flow.verifying) {
        flow.details.step='login_confirm';
        try { await this.json(['auth', 'login', '--device-code', flow.deviceCode, '--json'], flow.application); }
        catch (error) {
          flow.details.reason=classifyFeishuError(error);
          const reason = flow.details.reason;
          const denied = reason==='PERMISSION_DENIED';
          const expired = flow.expires<=Date.now() || reason==='AUTH_EXPIRED';
          const pending = /\bauthorization_pending\b/i.test([error.code,error.message,error.stderr,error.stdout].join(' '));
          const failure=bindingFailure(error,409, expired ? '授权已过期，请重新获取个人授权二维码' :
            denied ? '当前账号没有应用权限，请检查飞书应用可用范围或更换应用' :
            reason==='TIMEOUT' ? '确认超时，请检查网络和飞书授权状态后再确认' :
            '尚未完成授权，请先用有应用权限的飞书账号扫码授权，再点击“我已授权”');
          if (expired && failure.code!==policyCode) throw conflict('expired',failure.message);
          failure.conflictReason = failure.code===policyCode ? 'policy_restricted' : denied ? 'exchange_denied' :
            reason==='TIMEOUT' ? 'exchange_timeout' : pending ? 'exchange_pending' : 'exchange_failed';
          throw failure;
        }
        flow.verifying = true;
      }
      flow.details.step='identity_confirm';
      // Confirming a newly authorized identity still requires online proof.
      const state = await this.requireBound(flow.application, { allowDeferred: false }).catch(error=>{
        flow.details.reason=error.diagnosticCause ?? error.code ?? 'FEISHU_USER_CHECK_FAILED';
        throw error;
      });
      delete flow.details.reason;
      if (flow.appId && state.appId !== flow.appId) {
        flow.details.reason='APP_MISMATCH_OR_MISSING';
        throw conflict('app_mismatch','授权应用已发生变化，请重新扫码，未完成绑定');
      }
      recordTrace(this.store,'feishu.authorization.confirmed',{phase:'personal_authorization',status:'completed',appId:state.appId,flowId:flow.id});
      this.clear('success');
      return state;
    })().finally(() => {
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
  close() { this.registration.close(); this.clear('interrupted'); }
}
