import { randomUUID } from 'node:crypto';
import { FeishuOpenApiAuth } from './feishu-openapi-auth.mjs';
import { ServiceError } from './service-error.mjs';

const token = /^[\x21-\x7e]{1,4096}$/;
const login = () => Object.assign(new ServiceError(428, '请恢复原飞书应用和账号的授权后重试'), { code: 'FEISHU_OPENAPI_REAUTHORIZE' });
const unavailable = () => Object.assign(new ServiceError(503, '无法安全读取或保存飞书授权，请检查凭据存储后重试'), { code: 'FEISHU_OPENAPI_CREDENTIAL_STORE' });
const pending = () => Object.assign(new ServiceError(503, '飞书授权正在续期，请稍后重试'), { code: 'FEISHU_OPENAPI_REFRESH_PENDING' });
const isToken = value => typeof value === 'string' && token.test(value);

function keyFor(app) {
  if (typeof app?.appId !== 'string' || !/^cli_[A-Za-z0-9]{5,100}$/.test(app.appId) ||
      typeof app.ownerOpenId !== 'string' || !/^ou_[\w-]{1,200}$/.test(app.ownerOpenId)) throw login();
  return `${app.appId}:${app.ownerOpenId}`;
}

function grantFields(grant, now) {
  if (!isToken(grant?.accessToken) || !isToken(grant?.refreshToken) ||
      !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= now ||
      !Number.isSafeInteger(grant.refreshExpiresAt) || grant.refreshExpiresAt <= now) throw login();
  const { accessToken, refreshToken, expiresAt, refreshExpiresAt } = grant;
  const scopes = Array.isArray(grant.scopes) && grant.scopes.length <= 200 &&
    grant.scopes.every(value => typeof value === 'string' && /^[\w.:-]{1,150}$/.test(value)) ? [...new Set(grant.scopes)] : undefined;
  return { accessToken, refreshToken, expiresAt, refreshExpiresAt, ...(scopes ? { scopes } : {}) };
}

// Useful for an interactive/session-only deployment. No credentials cross a
// process boundary or survive restarting it. Persistent implementations must
// provide protected storage with atomic, exclusive read/replace for each key.
export function createVolatileFeishuCredentials() {
  const records = new Map();
  return {
    async modify(key, change) {
      const next = change(records.get(key));
      if (next === null) records.delete(key);
      else if (next !== undefined) records.set(key, next);
    },
  };
}

// Workbench integrations must choose a credential provider explicitly. Never
// substitute the legacy CLI profile, the host's plaintext default, or a bot.
export class FeishuOpenApiGrants {
  #inFlight = new Map();
  constructor({ credentials, client = options => new FeishuOpenApiAuth(options), now = Date.now,
    refreshAhead = 60_000, refreshWindow = 45_000 }) {
    this.credentials = credentials;
    this.client = client;
    this.now = now;
    this.refreshAhead = refreshAhead;
    this.refreshWindow = refreshWindow;
  }

  async #modify(key, change) {
    try { await this.credentials.modify(key, change); }
    catch { throw unavailable(); }
  }

  async authorize(application, appSecret, grant, { canCommit = () => true } = {}) {
    const key = keyFor(application), { appId, ownerOpenId } = application;
    if (typeof appSecret !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(appSecret)) throw login();
    const values = grantFields(grant, this.now());
    try {
      const verified = await this.client({ appId, appSecret }).verifySameOwner(values.accessToken, ownerOpenId);
      if (verified?.openId !== ownerOpenId) throw login();
    } catch { throw login(); }
    const stored = { appId, ownerOpenId, appSecret, ...grantFields(values, this.now()) };
    let committing = false;
    await this.#modify(key, () => {
      if (!canCommit()) return;
      committing = true;
      return stored;
    });
    if (!committing) throw login();
  }

  async forget(application) {
    await this.#modify(keyFor(application), () => null);
  }

  async getApplicationSecret(application) {
    const key = keyFor(application);
    let secret;
    await this.#modify(key, saved => {
      if (saved?.appId === application.appId && saved.ownerOpenId === application.ownerOpenId && isToken(saved.appSecret)) {
        secret = saved.appSecret;
      }
    });
    if (!secret) throw login();
    return secret;
  }

  async getUserAccessToken(application) {
    return (await this.getUserGrant(application)).accessToken;
  }

  async getUserGrant(application) {
    const key = keyFor(application);
    if (this.#inFlight.has(key)) return this.#inFlight.get(key);
    // Isolate the identity from changes to the caller's current selection.
    const { appId, ownerOpenId } = application;
    const work = this.#resolve(key, appId, ownerOpenId).finally(() => this.#inFlight.delete(key));
    this.#inFlight.set(key, work);
    return work;
  }

  async #resolve(key, appId, ownerOpenId) {
    let current, temporary = false, usable;
    const rotation = randomUUID();
    await this.#modify(key, saved => {
      if (saved?.appId !== appId || saved.ownerOpenId !== ownerOpenId) return;
      const time = this.now();
      if (saved.rotation) { temporary = time < saved.rotationUntil; return; }
      if (isToken(saved.accessToken) && Number.isSafeInteger(saved.expiresAt) && saved.expiresAt > time + this.refreshAhead) {
        usable = { accessToken: saved.accessToken, scopes: Array.isArray(saved.scopes) ? [...saved.scopes] : undefined };
        return;
      }
      if (!isToken(saved.appSecret) || !isToken(saved.refreshToken) ||
          !Number.isSafeInteger(saved.refreshExpiresAt) || saved.refreshExpiresAt <= time) return;
      current = { appSecret: saved.appSecret, refreshToken: saved.refreshToken, scopes: saved.scopes };
      // Commit the intent before the one-time token is used. A crash or a lost
      // response must not allow the next process to repeat that same exchange.
      return { appId, ownerOpenId, rotation, rotationUntil: time + this.refreshWindow };
    });
    if (usable) return usable;
    if (!current) throw temporary ? pending() : login();

    let updated;
    try {
      const client = this.client({ appId, appSecret: current.appSecret });
      const grant = await client.refresh(current.refreshToken);
      // OAuth refresh may omit scope when unchanged; never widen a reduced grant.
      updated = grantFields({ ...grant, scopes: grant.scopes ?? current.scopes }, this.now());
      const verified = await client.verifySameOwner(updated.accessToken, ownerOpenId);
      if (verified?.openId !== ownerOpenId) throw login();
      updated = grantFields(updated, this.now());
    } catch {
      await this.#modify(key, saved => saved?.rotation === rotation ? { appId, ownerOpenId } : undefined);
      throw login();
    }
    let committed = false;
    await this.#modify(key, saved => {
      if (saved?.rotation !== rotation) return;
      committed = true;
      return { appId, ownerOpenId, appSecret: current.appSecret, ...updated };
    });
    if (!committed) throw login();
    return { accessToken: updated.accessToken, scopes: updated.scopes ? [...updated.scopes] : undefined };
  }
}
