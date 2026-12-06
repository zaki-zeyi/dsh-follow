import { isFeishuOpenApiAppId } from './feishu-openapi-auth.mjs';

const api = 'https://open.feishu.cn/open-apis';
const tenantTokenUrl = `${api}/auth/v3/tenant_access_token/internal`;
const botInfoUrl = `${api}/bot/v3/info`;
const sendMessageUrl = `${api}/im/v1/messages?receive_id_type=open_id`;
const visibleText = (value, max) => typeof value === 'string' && value.length > 0 &&
  value.length <= max && !/[^\x21-\x7e]/.test(value);
const isOpenId = value => typeof value === 'string' && /^ou_[\w-]{1,200}$/.test(value);

function failure(code, phase, message) {
  return Object.assign(new Error(message), { code, phase });
}

function unconfirmed(phase) {
  return phase === 'send'
    ? failure('BOT_SEND_UNCONFIRMED', phase, 'Feishu bot send was not confirmed')
    : failure('BOT_UNAVAILABLE', phase, 'Feishu bot unavailable');
}

// A tenant grant is private to this application's bot operations. Never expose
// it as a generic access token or use another identity if the exchange fails.
export class FeishuOpenApiBot {
  #appId;
  #appSecret;
  #fetch;
  #timeout;

  constructor({ appId, appSecret, fetch = globalThis.fetch, timeout = 15_000 } = {}) {
    if (!isFeishuOpenApiAppId(appId) || !visibleText(appSecret, 512)) {
      throw failure('INVALID_APP_CREDENTIALS', 'input', 'Invalid Feishu application credentials');
    }
    if (typeof fetch !== 'function' || !Number.isInteger(timeout) || timeout < 1 || timeout > 0xffffffff) {
      throw failure('INVALID_BOT_OPTIONS', 'input', 'Invalid Feishu bot client options');
    }
    this.#appId = appId;
    this.#appSecret = appSecret;
    this.#fetch = fetch;
    this.#timeout = timeout;
  }

  #deadline(signal) {
    const timeout = AbortSignal.timeout(this.#timeout);
    if (signal === undefined) return timeout;
    try { return AbortSignal.any([signal, timeout]); }
    catch { throw failure('INVALID_BOT_OPTIONS', 'input', 'Invalid Feishu bot client options'); }
  }

  async #request(url, phase, signal, { token, body } = {}) {
    try {
      signal.throwIfAborted();
      const response = await this.#fetch(url, {
        method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json; charset=utf-8' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (response.ok === true && !response.redirected) {
        const data = await response.json();
        signal.throwIfAborted();
        if (data?.code === 0) return data;
      }
    } catch {
      // Remote payloads, abort reasons and transport errors may echo secrets or text.
    }
    throw unconfirmed(phase);
  }

  async #tenantToken(signal) {
    const data = await this.#request(tenantTokenUrl, 'tenant_token', signal, {
      body: { app_id: this.#appId, app_secret: this.#appSecret },
    });
    const token = data.tenant_access_token;
    if (!visibleText(token, 4096) || !/^[A-Za-z0-9._~+/\-]+=*$/.test(token)) throw unconfirmed('tenant_token');
    return token;
  }

  async getBotInfo({ signal } = {}) {
    const deadline = this.#deadline(signal);
    const token = await this.#tenantToken(deadline);
    const { bot } = await this.#request(botInfoUrl, 'bot_info', deadline, { token });
    // This endpoint uses a top-level bot envelope, unlike newer data envelopes.
    if (!isOpenId(bot?.open_id) || (Object.hasOwn(bot, 'activate_status') && bot.activate_status !== 2)) {
      throw unconfirmed('bot_info');
    }
    return { openId: bot.open_id, appName: typeof bot.app_name === 'string' ? bot.app_name.trim().slice(0, 100) : '' };
  }

  async sendText({ openId, text, uuid, signal } = {}) {
    // Feishu accepts custom idempotency strings up to 50 characters. Require the
    // caller's stable value and pass it through exactly; never retry a send here.
    if (!isOpenId(openId) || typeof text !== 'string' || !text.trim() ||
        typeof uuid !== 'string' || !uuid.trim() || [...uuid].length > 50) {
      throw failure('INVALID_BOT_MESSAGE', 'input', 'Invalid Feishu bot message');
    }
    const deadline = this.#deadline(signal);
    const token = await this.#tenantToken(deadline);
    const { data } = await this.#request(sendMessageUrl, 'send', deadline, {
      token, body: { receive_id: openId, msg_type: 'text', content: JSON.stringify({ text }), uuid },
    });
    if (!visibleText(data?.message_id, 256)) throw unconfirmed('send');
    return { messageId: data.message_id };
  }
}
