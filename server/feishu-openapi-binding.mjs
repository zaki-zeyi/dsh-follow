import { randomUUID } from 'node:crypto';
import QRCode from 'qrcode';
import { FeishuOpenApiAuth, isFeishuOpenApiAppId } from './feishu-openapi-auth.mjs';
import { FeishuOpenApiGrants } from './feishu-openapi-grants.mjs';
import { FeishuOpenApiBot } from './feishu-openapi-bot.mjs';
import { FeishuRegistration } from './feishu-registration.mjs';
import { requiredScopes as requestedScopes, requiredTenantScopes } from './feishu-binding.mjs';
import { ServiceError } from './service-error.mjs';

const setting = 'feishu-application';
const maxPendingMs = 600_000;
const ownerPattern = /^ou_[\w-]{1,200}$/;
const validOwner = value => typeof value === 'string' && ownerPattern.test(value);
const validSecret = value => typeof value === 'string' && /^[\x21-\x7e]{1,512}$/.test(value);
const validProfile = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value);
const hasProfile = app => app?.mode === 'custom' && isFeishuOpenApiAppId(app.appId) && validProfile(app.profile);
const knownApplication = app => hasProfile(app) && validOwner(app.ownerOpenId);
const unownedApplication = app => hasProfile(app) && app.ownerOpenId == null;
const same = (a, b) => ['mode', 'profile', 'appId', 'ownerOpenId'].every(field => a?.[field] === b?.[field]);
const unavailable = () => new ServiceError(428, '请恢复原飞书应用和账号的授权后重试');
const needsReplacement = () => Object.assign(new ServiceError(428, '原应用缺少已验证的账号，请使用“更换应用”重新验证；不会接管原任务'),
  { code: 'FEISHU_OPENAPI_REPLACEMENT_REQUIRED' });
const superseded = () => new ServiceError(409, '授权流程或应用已变化，请重新扫码，原绑定仍保留');
const credentialError = () => Object.assign(new ServiceError(503, '无法安全读取或保存飞书授权，请检查凭据存储后重试'),
  { code: 'FEISHU_OPENAPI_CREDENTIAL_STORE' });
const reauthorize = 'FEISHU_OPENAPI_REAUTHORIZE';
const optionalScopes = ['space:document:delete'];
// Offline access is proven by the required refresh token, not the reported scope list.
const requiredScopes = requestedScopes.filter(scope => scope !== 'offline_access' && !optionalScopes.includes(scope));
const missing = scopes => requiredScopes.filter(scope => !Array.isArray(scopes) || !scopes.includes(scope));
const verifyPng = bytes => Buffer.isBuffer(bytes) && bytes.length <= 1024 * 1024 &&
  bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

// Isolated runtime integration. Do not enable the application default until
// both queue and read/notification callers use the same verified identity.
export class FeishuOpenApiBinding {
  #flow;
  #pending;
  #flowRevision = 0;
  #closed = false;
  #credentials;
  constructor({ store, credentials, registerApp, client = options => new FeishuOpenApiAuth(options),
    renderQr = url => QRCode.toBuffer(url), now = Date.now, bot = options => new FeishuOpenApiBot(options), recycleAvailable = false }) {
    this.transport = 'openapi';
    this.store = store;
    this.scopes = requestedScopes;
    this.requiredScopes = requiredScopes;
    this.optionalScopes = optionalScopes;
    this.tenantScopes = requiredTenantScopes;
    this.now = now;
    this.client = client;
    this.bot = bot;
    this.recycleAvailable = recycleAvailable;
    this.#credentials = credentials;
    this.grants = new FeishuOpenApiGrants({ credentials, client, now });
    const render = async url => {
      const bytes = await renderQr(url);
      if (!verifyPng(bytes)) throw new ServiceError(503, '无法生成飞书授权二维码');
      return bytes;
    };
    this.renderQr = render;
    this.connectionMonitor = { check: () => this.#checkConnection() };
    this.registration = new FeishuRegistration(this, registerApp, {
      renderQr: render,
      stage: ({ appId, appSecret, ownerOpenId, ...flow }) => this.stageRegistration(appId, appSecret, ownerOpenId, flow),
      target: (selected, options) => this.#registrationTarget(selected, options),
      isCurrent: selected => this.#selectionCurrent(selected),
      cancel: id => { if (this.#pending?.registrationId === id) this.#dropPending(); },
    });
  }

  applicationSnapshot() { return this.store.setting(setting) ?? { mode: 'default' }; }
  async applicationInfo() {
    const selected = this.applicationSnapshot();
    return { mode: selected.mode, appId: selected.appId ?? '', hasSecret: (await this.status(selected)).bound };
  }

  async configureApplication() {
    throw new ServiceError(409, '请通过官方扫码登记飞书应用，不会修改现有绑定');
  }

  #selectionCurrent(expected) {
    const selected = this.applicationSnapshot();
    if (this.#pending && !same(this.#pending.previous, selected)) this.#dropPending();
    return !this.#closed && same(expected, selected);
  }

  #registrationTarget(previous, { replace = false, repairBot = false } = {}) {
    if (!this.#selectionCurrent(previous)) throw superseded();
    if (repairBot && replace) throw new ServiceError(409, '更新机器人权限不能更换飞书应用或账号');
    if (knownApplication(previous)) return replace ? undefined : previous.appId;
    if (unownedApplication(previous)) {
      if (replace) return undefined;
      throw needsReplacement();
    }
    if (!repairBot && same(previous, { mode: 'default' })) return undefined;
    throw unavailable();
  }

  // SDK success stages the exact credentials in memory. Only personal consent
  // verified against the SDK owner can use them to change the selection.
  stageRegistration(appId, appSecret, ownerOpenId, { previous = this.applicationSnapshot(), replace, repairBot, registrationId } = {}) {
    const target = this.#registrationTarget(previous, { replace, repairBot });
    if (!isFeishuOpenApiAppId(appId) || !validSecret(appSecret) || !validOwner(ownerOpenId) ||
        (target && (target !== appId || previous.ownerOpenId !== ownerOpenId))) throw unavailable();
    const sameIdentity = knownApplication(previous) && previous.appId === appId && previous.ownerOpenId === ownerOpenId;
    const pending = { previous, application: { mode: 'custom', appId, ownerOpenId,
      profile: sameIdentity ? previous.profile : `research-${randomUUID()}` }, appSecret, registrationId, expires: this.now() + maxPendingMs };
    this.#dropPending();
    pending.timer = setTimeout(() => { if (this.#pending === pending) this.#dropPending(); }, maxPendingMs);
    pending.timer.unref?.();
    this.#pending = pending;
  }

  #pendingFor(previous) {
    const p = this.#pending;
    return p && p.expires > this.now() && same(previous, p.previous) ? p : undefined;
  }

  #dropPending() {
    const p = this.#pending;
    if (!p) return;
    this.#pending = undefined;
    clearTimeout(p.timer);
    if (this.#flow?.pending === p) this.#clearFlow();
  }

  #statusHint(application) {
    return { transport: this.transport, appId: isFeishuOpenApiAppId(application?.appId) ? application.appId : undefined,
      bound: false, available: true, registrationRequired: false };
  }

  #authorizedStatus(application, scopes) {
    const hint = this.#statusHint(application), missingScopes = missing(scopes);
    if (missingScopes.length) return { ...hint, authenticated: true, missingScopes, error: '飞书云盘和文档权限不完整，请重新授权' };
    return { ...hint, bound: true, authenticated: true, openId: application.ownerOpenId, userName: '飞书用户',
      importReady: true, deletionReady: this.recycleAvailable && scopes.includes('space:document:delete') };
  }

  async status(application = this.applicationSnapshot()) {
    const hint = this.#statusHint(application);
    const failure = (error, hints = {}) => ({ ...hint, ...hints, available: error.status !== 503, code: error.code, error: error.message });
    const current = () => this.#selectionCurrent(application);
    if (!current()) return failure(unavailable());
    if (!knownApplication(application)) {
      const replacement = unownedApplication(application);
      const registrationRequired = !this.#pendingFor(application);
      return failure(replacement && registrationRequired ? needsReplacement() : unavailable(),
        { registrationRequired, ...(replacement && registrationRequired ? { replacementRequired: true } : {}) });
    }
    try {
      const grant = await this.grants.getUserGrant(application);
      if (!current()) return failure(unavailable());
      return this.#authorizedStatus(application, grant.scopes);
    } catch (error) {
      if (!current()) return failure(unavailable());
      if (error.code !== reauthorize || this.#pendingFor(application)) return failure(error);
      try { await this.grants.getApplicationSecret(application); }
      catch (secretError) {
        if (!current()) return failure(unavailable());
        return failure(secretError, { registrationRequired: secretError.code === reauthorize && !this.#pendingFor(application) });
      }
      return current() ? failure(error) : failure(unavailable());
    }
  }

  async getUserAccessToken(application) {
    if (this.#closed || !knownApplication(application) || !same(application, this.applicationSnapshot())) throw unavailable();
    const grant = await this.grants.getUserGrant(application);
    if (this.#closed || !same(application, this.applicationSnapshot()) || missing(grant.scopes).length) throw unavailable();
    return grant.accessToken;
  }

  async requireBound(application = this.applicationSnapshot()) {
    const state = await this.status(application);
    if (!state.bound) throw Object.assign(new ServiceError(428, state.error ?? unavailable().message), { code: state.code });
    return state;
  }

  async #checkConnection() {
    const started = this.now(), application = this.applicationSnapshot();
    const state = await this.status(application);
    let userCode = state.missingScopes?.length ? 'SCOPE_MISSING' : state.code ?? 'USER_AUTH_REQUIRED';
    if (state.bound) {
      try {
        const appSecret = await this.grants.getApplicationSecret(application);
        const accessToken = await this.getUserAccessToken(application);
        const { openId } = await this.client({ appId: application.appId, appSecret }).verifySameOwner(accessToken, application.ownerOpenId);
        if (openId === application.ownerOpenId && same(application, this.applicationSnapshot())) userCode = 'OK';
      } catch { /* A local grant alone does not prove the live Feishu identity. */ }
    }
    const checks = [{ phase: 'user_authorization', status: userCode === 'OK' ? 'ok' : 'error', code: userCode }];
    if (userCode === 'OK') {
      let botCode = 'BOT_NOT_READY';
      try {
        await (await this.#botFor(application)).getBotInfo();
        if (same(application, this.applicationSnapshot())) botCode = 'OK';
      } catch { /* Do not send a message or expose upstream response text. */ }
      checks.push({ phase: 'bot_identity', status: botCode === 'OK' ? 'ok' : 'error', code: botCode });
    }
    const checked = this.now();
    return { checkedAt: new Date(checked).toISOString(), durationMs: Math.max(0, checked - started),
      status: checks.every(check => check.status === 'ok') ? 'ok' : 'error', appId: application.appId,
      missingScopes: state.missingScopes ?? [], checks };
  }

  async #botFor(application) {
    if (this.#closed || !knownApplication(application) || !same(application, this.applicationSnapshot())) throw unavailable();
    const appSecret = await this.grants.getApplicationSecret(application);
    if (this.#closed || !same(application, this.applicationSnapshot())) throw unavailable();
    return this.bot({ appId: application.appId, appSecret });
  }

  async verifyNotificationRecipient(application, recipient) {
    if (recipient !== application.ownerOpenId) throw Object.assign(unavailable(), { code: 'BINDING_CHANGED' });
    await this.requireBound(application);
    await (await this.#botFor(application)).getBotInfo();
  }

  async sendBotNotification(application, recipient, text, uuid) {
    if (recipient !== application.ownerOpenId) throw Object.assign(unavailable(), { code: 'BINDING_CHANGED' });
    return (await this.#botFor(application)).sendText({ openId: recipient, text, uuid });
  }

  async start({ rebind = false } = {}) {
    if (this.#closed) throw new ServiceError(503, '飞书服务已停止');
    if (this.registration.busy || this.completing) throw superseded();
    if (this.starting) return this.starting;
    this.starting = this.#begin(rebind).finally(() => { this.starting = null; });
    return this.starting;
  }

  async #begin(rebind) {
    if (this.#flow && !rebind && this.#flowCurrent(this.#flow)) return this.#publicFlow();
    this.#clearFlow();
    const revision = this.#flowRevision, previous = this.applicationSnapshot();
    if (!this.#selectionCurrent(previous)) throw superseded();
    const pending = this.#pendingFor(previous), application = pending?.application ?? previous;
    const current = () => this.#selectionCurrent(previous) && this.#flowRevision === revision &&
      (!pending || this.#pendingFor(previous) === pending);
    if (!pending && !knownApplication(previous)) throw unownedApplication(previous) ? needsReplacement() : unavailable();
    if (!pending && !rebind) {
      const state = await this.status(previous);
      if (!current()) throw superseded();
      if (state.bound) return state;
    }
    let appSecret;
    try { appSecret = pending?.appSecret ?? await this.grants.getApplicationSecret(application); }
    catch (error) { if (!current()) throw superseded(); throw error; }
    if (!current()) throw superseded();
    const client = this.client({ appId: application.appId, appSecret });
    let authorization, png;
    try {
      authorization = await client.begin(this.scopes.join(' '));
      if (!current()) throw superseded();
      // The current UI expects the QR to contain the complete Feishu URL; a
      // bare verification URL could show the wrong, non-scannable step.
      if (authorization.userCode) throw unavailable();
      png = await this.renderQr(authorization.url);
    } catch {
      if (authorization) client.cancel(authorization);
      if (!current()) throw superseded();
      throw new ServiceError(503, '无法生成完整的飞书授权二维码，请检查网络或重新登记应用');
    }
    const expires = Math.min(authorization.expiresAt, pending?.expires ?? Infinity), ttl = expires - this.now();
    if (!current() || !Number.isFinite(ttl) || ttl <= 0) { client.cancel(authorization); throw superseded(); }
    const flow = { id: randomUUID(), previous, application, pending, appSecret, client, authorization, expires, png, rebind };
    flow.timer = setTimeout(() => { if (this.#flow === flow) this.#clearFlow(); }, ttl);
    flow.timer.unref?.();
    this.#flow = flow;
    return this.#publicFlow();
  }

  #flowCurrent(f) {
    return this.#selectionCurrent(f.previous) && this.#flow === f && f.expires > this.now() &&
      (!f.pending || this.#pendingFor(f.previous) === f.pending);
  }

  #publicFlow() {
    const f = this.#flow;
    return { transport: this.transport, bound: false, registrationRequired: false, rebind: f.rebind, appId: f.application.appId, flowId: f.id,
      authorizationUrl: f.authorization.url, expiresAt: new Date(f.expires).toISOString() };
  }

  qr(id) {
    const f = this.#flow;
    if (!f || f.id !== id || !this.#flowCurrent(f)) throw new ServiceError(404, '授权二维码已失效，请重新绑定飞书');
    return f.png;
  }

  async complete(id) {
    const f = this.#flow;
    if (!f || f.id !== id || !this.#flowCurrent(f)) throw superseded();
    if (this.completing) return this.completing;
    this.completing = this.#complete(f).finally(() => {
      if (this.#flow === f) this.#clearFlow();
      this.completing = null;
    });
    return this.completing;
  }

  async #modifyProfile(app, update) {
    try { await this.#credentials.modify(`openapi-profile:${app.appId}:${app.ownerOpenId}`, update); }
    catch { throw credentialError(); }
  }

  async #replacementProfile(f, canCommit) {
    const { previous, application } = f;
    if (same(previous, application)) return application.profile;
    let profile = application.profile;
    await this.#modifyProfile(application, saved => {
      if (canCommit() && validProfile(saved?.profile) && saved.profile !== previous.profile) profile = saved.profile;
    });
    if (!canCommit()) throw superseded();
    return profile;
  }

  async #complete(f) {
    let grant;
    try { grant = await f.client.complete(f.authorization); }
    catch { throw new ServiceError(409, '尚未完成飞书授权，请重新扫码'); }
    const canCommit = () => this.#flowCurrent(f);
    if (!canCommit()) throw superseded();
    const scopes = this.scopes.filter(scope => Array.isArray(grant?.scopes) && grant.scopes.includes(scope));
    if (missing(scopes).length) throw new ServiceError(428, '飞书云盘和文档权限不完整，请重新授权');
    const profile = await this.#replacementProfile(f, canCommit);
    if (!canCommit()) throw superseded();
    const application = { ...f.application, profile };
    try { await this.grants.authorize(application, f.appSecret, { ...grant, scopes }, { canCommit }); }
    catch (error) { if (!canCommit()) throw superseded(); throw error; }
    if (!canCommit()) throw superseded();
    // Preserve the established profile when leaving a known identity. Never
    // record a legacy profile whose previous owner is unknown.
    if (!same(f.previous, application) && knownApplication(f.previous)) {
      await this.#modifyProfile(f.previous, () => canCommit() ? { profile: f.previous.profile } : undefined);
      if (!canCommit()) throw superseded();
    }
    this.store.saveSetting(setting, application);
    this.#dropPending();
    return this.#authorizedStatus(application, scopes);
  }

  #clearFlow() {
    const f = this.#flow;
    this.#flow = undefined;
    this.#flowRevision++;
    if (f) { clearTimeout(f.timer); f.client.cancel(f.authorization); }
  }
  clear() { this.#dropPending(); this.#clearFlow(); }
  async close() {
    this.#closed = true;
    this.registration.close();
    this.clear();
    await Promise.allSettled([this.starting, this.completing]);
  }
}
