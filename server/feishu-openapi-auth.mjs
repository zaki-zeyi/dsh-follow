import { setTimeout as sleep } from 'node:timers/promises';

const accounts = 'https://accounts.feishu.cn';
const api = 'https://open.feishu.cn';
const tokenUrl = `${accounts}/oauth/v3/token`;
const maxDeviceSeconds = 600;
const requestTimeoutMs = 15_000;
const safeText = (value, max = 4096) => typeof value === 'string' && value.length > 0 &&
  value.length <= max && !/[^\x21-\x7e]/.test(value);
const validOpenId = value => typeof value === 'string' && /^ou_[\w-]{1,200}$/.test(value);

export const isFeishuOpenApiAppId = value => typeof value === 'string' && /^cli_[A-Za-z0-9]{5,100}$/.test(value);

function fail(code, phase) { throw { code, phase }; }

function verificationUrl(value) {
  if (typeof value !== 'string') return;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      ['open.feishu.cn', 'accounts.feishu.cn'].includes(url.hostname)) return url.href;
  } catch {}
}

function expiresAt(now, seconds) {
  if (!Number.isSafeInteger(seconds) || seconds < 1) return;
  const expiry = now + seconds * 1000;
  if (Number.isSafeInteger(expiry)) return expiry;
}

function verifyGrant({ ok, data }, phase, now) {
  if (!ok || !data || data.error || (data.code != null && data.code !== 0) || !safeText(data.access_token)) {
    fail('AUTHORIZATION_REJECTED', phase);
  }
  // Do not retry without proof or otherwise downgrade sender-constrained grants.
  if (typeof data.token_type !== 'string' || data.token_type.toLowerCase() !== 'bearer') fail('TOKEN_TYPE_UNSUPPORTED', phase);
  if (!safeText(data.refresh_token)) fail('NO_REFRESH_TOKEN', phase);
  const scopes = typeof data.scope === 'string' && data.scope.length <= 4096
    ? data.scope.split(/[ ,]+/).filter(value => /^[\w.:-]{1,150}$/.test(value)) : undefined;
  return { accessToken: data.access_token, refreshToken: data.refresh_token,
    expiresAt: expiresAt(now, data.expires_in), refreshExpiresAt: expiresAt(now, data.refresh_token_expires_in),
    ...(scopes ? { scopes: [...new Set(scopes)] } : {}) };
}

// Personal device authorization only. The caller owns verification and storage
// of any returned grant; this client never substitutes an app or bot token.
export class FeishuOpenApiAuth {
  #appId;
  #appSecret;
  #fetch;
  #wait;
  #now;
  #devices = new WeakMap();

  constructor({ appId, appSecret, fetch = globalThis.fetch, wait = sleep, now = Date.now } = {}) {
    if (!isFeishuOpenApiAppId(appId) || !safeText(appSecret, 512)) fail('INVALID_APP_CREDENTIALS', 'input');
    this.#appId = appId;
    this.#appSecret = appSecret;
    this.#fetch = fetch;
    this.#wait = wait;
    this.#now = now;
  }

  async #request(url, phase, { data, authorization, form = false, timeout = requestTimeoutMs, signal } = {}) {
    try {
      const deadline = AbortSignal.timeout(timeout);
      const response = await this.#fetch(url, {
        method: data ? 'POST' : 'GET', redirect: 'error', signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        headers: {
          ...(authorization ? { Authorization: authorization } : {}),
          ...(data ? { 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json' } : {}),
        },
        ...(data ? { body: form ? new URLSearchParams(data) : JSON.stringify(data) } : {}),
      });
      return { ok: response.ok, data: await response.json() };
    } catch {
      // The upstream body and network error may contain submitted credentials.
      fail(signal?.aborted ? 'SCAN_CANCELLED' : 'NETWORK_OR_INVALID_RESPONSE', phase);
    }
  }

  async begin(scope) {
    if (typeof scope !== 'string' || !scope.trim() || /[^\x20-\x7e]/.test(scope)) fail('INVALID_SCOPE', 'input');
    const { ok, data } = await this.#request(`${accounts}/oauth/v1/device_authorization`, 'device', {
      authorization: `Basic ${Buffer.from(`${this.#appId}:${this.#appSecret}`).toString('base64')}`,
      data: { client_id: this.#appId, scope }, form: true,
    });
    const completeUrl = verificationUrl(data?.verification_uri_complete);
    const url = completeUrl || verificationUrl(data?.verification_uri);
    const userCode = !completeUrl && typeof data?.user_code === 'string' && /^[A-Za-z0-9-]{1,32}$/.test(data.user_code) ? data.user_code : undefined;
    if (!ok || !data || data.error || (data.code != null && data.code !== 0) || !url || (!completeUrl && !userCode) ||
      !safeText(data.device_code)) fail('DEVICE_START_REJECTED', 'device');

    const interval = Number(data.interval ?? 5);
    const expires = Number(data.expires_in ?? 240);
    if (!Number.isSafeInteger(interval) || interval < 1 || !Number.isSafeInteger(expires) || expires < 1) {
      fail('INVALID_DEVICE_DEADLINE', 'device');
    }
    const lifetime = Math.min(expires, maxDeviceSeconds) * 1000;
    const authorization = Object.freeze({ url, userCode, expiresAt: this.#now() + lifetime,
      intervalMs: Math.min(interval, maxDeviceSeconds) * 1000 });
    // Displayable details double as a local handle; the private code is never
    // returned and a copied or foreign handle cannot start an exchange.
    this.#devices.set(authorization, { deviceCode: data.device_code, lifetime, controller: new AbortController() });
    return authorization;
  }

  complete(authorization) {
    const state = this.#devices.get(authorization);
    if (!state) return Promise.reject({ code: 'INVALID_DEVICE_SESSION', phase: 'authorize' });
    if (!state.completion) {
      const { deviceCode, lifetime, controller } = state;
      state.deviceCode = undefined;
      state.completion = Promise.resolve().then(() => this.#poll(authorization, deviceCode, lifetime, controller.signal));
    }
    return state.completion;
  }

  cancel(authorization) {
    this.#devices.get(authorization)?.controller.abort();
    this.#devices.delete(authorization);
  }

  async #poll({ expiresAt, intervalMs }, deviceCode, lifetime, signal) {
    let requestedWait = 0;
    const remaining = () => Math.min(expiresAt - this.#now(), lifetime - requestedWait);
    while (intervalMs < remaining()) {
      if (signal.aborted) fail('SCAN_CANCELLED', 'authorize');
      try { await this.#wait(intervalMs, undefined, { signal }); }
      catch { fail(signal.aborted ? 'SCAN_CANCELLED' : 'NETWORK_OR_INVALID_RESPONSE', 'authorize'); }
      if (signal.aborted) fail('SCAN_CANCELLED', 'authorize');
      requestedWait += intervalMs;
      const timeLeft = remaining();
      if (timeLeft <= 0) break;
      const response = await this.#request(tokenUrl, 'authorize', { form: true, signal,
        timeout: Math.min(requestTimeoutMs, timeLeft), data: {
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode,
          client_id: this.#appId, client_secret: this.#appSecret,
        },
      });
      if (signal.aborted) fail('SCAN_CANCELLED', 'authorize');
      if (remaining() <= 0) break;
      const error = response.data?.error;
      if (error === 'authorization_pending') continue;
      if (error === 'slow_down') { intervalMs += 5000; continue; }
      if (error === 'access_denied') fail('SCAN_DENIED', 'authorize');
      if (error === 'expired_token' || error === 'invalid_grant') fail('SCAN_EXPIRED', 'authorize');
      return verifyGrant(response, 'authorize', this.#now());
    }
    fail('SCAN_EXPIRED', 'authorize');
  }

  async #getUserInfo(accessToken, phase) {
    if (!safeText(accessToken)) fail('IDENTITY_NOT_VERIFIED', phase);
    const { ok, data } = await this.#request(`${api}/open-apis/authen/v1/user_info`, phase,
      { authorization: `Bearer ${accessToken}` });
    const openId = data?.data?.open_id;
    if (!ok || data?.code !== 0 || !validOpenId(openId)) fail('IDENTITY_NOT_VERIFIED', phase);
    return { openId };
  }

  getUserInfo(accessToken) {
    return this.#getUserInfo(accessToken, 'identity');
  }

  async verifySameOwner(accessToken, expectedOpenId) {
    if (!validOpenId(expectedOpenId)) fail('IDENTITY_NOT_VERIFIED', 'refresh_identity');
    const owner = await this.#getUserInfo(accessToken, 'refresh_identity');
    if (owner.openId !== expectedOpenId) fail('IDENTITY_CHANGED', 'refresh_identity');
    return owner;
  }

  async refresh(refreshToken) {
    if (!safeText(refreshToken)) fail('NO_REFRESH_TOKEN', 'refresh');
    return verifyGrant(await this.#request(tokenUrl, 'refresh', { data: {
      grant_type: 'refresh_token', client_id: this.#appId, client_secret: this.#appSecret, refresh_token: refreshToken,
    } }), 'refresh', this.#now());
  }
}
