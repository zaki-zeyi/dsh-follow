import { randomBytes, randomUUID } from 'node:crypto';

// Tencent iLink, using the same QR and text-message protocol as dsh-im.
const initialBase = 'https://ilinkai.weixin.qq.com/';
const headers = { 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': String(0x020406) };
const base_info = { channel_version: '2.4.6' };

export function trustedWeChatUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash ||
      !/(^|\.)(weixin\.qq\.com|wechat\.com)$/i.test(url.hostname)) {
    throw new Error('Untrusted WeChat URL');
  }
  return url;
}

export function weChatBase(value = initialBase) {
  const base = trustedWeChatUrl(value.includes('://') ? value : `https://${value}`);
  if (base.search) throw new Error('Unexpected WeChat server URL');
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  return base.href;
}

export function createWeChatApi(fetchImpl = fetch) {
  async function request(base, path, { token, body, signal, timeout = 10_000 } = {}) {
    const url = new URL(`ilink/bot/${path}`, weChatBase(base));
    const limit = AbortSignal.timeout(timeout);
    const response = await fetchImpl(url, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, limit]) : limit,
      headers: {
        ...headers,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(token === undefined ? {} : {
          AuthorizationType: 'ilink_bot_token',
          'X-WECHAT-UIN': Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64'),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }).catch(error => {
      if (signal?.aborted || error.name === 'TimeoutError') throw error;
      throw Object.assign(new Error('WeChat network unavailable'), { transient: true, cause: error });
    });
    if (!response.ok) throw Object.assign(new Error('WeChat request failed'), { expired: [401, 403].includes(response.status), transient: response.status >= 500, httpStatus: response.status });
    const result = await response.json();
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Invalid WeChat response');
    const code = [result.ret, result.errcode].find(value => value !== undefined && value !== 0 && value !== '0');
    if (code !== undefined) throw Object.assign(new Error('WeChat rejected the request'), { expired: [result.ret,result.errcode].some(value => String(value)==='-14'), rejected: true });
    return result;
  }
  return {
    begin: signal => request(initialBase, 'get_bot_qrcode?bot_type=3', { token: '', body: { local_token_list: [] }, signal }),
    login: ({ base, ticket, code, signal }) => request(base, `get_qrcode_status?${new URLSearchParams({ qrcode: ticket, ...(code ? { verify_code: code } : {}) })}`, { signal, timeout: 35_000 }),
    connect: (account, signal) => request(account.base, 'msg/notifystart', { token: account.token, body: { base_info }, signal }),
    updates: (account, signal) => request(account.base, 'getupdates', { token: account.token, body: { get_updates_buf: account.cursor, base_info }, signal, timeout: 40_000 }),
    send: (account, text, signal) => request(account.base, 'sendmessage', { token: account.token, signal, body: {
      msg: {
        from_user_id: '', to_user_id: account.owner, client_id: `dsh-follow-${randomUUID()}`,
        message_type: 2, message_state: 2, context_token: account.context,
        item_list: [{ type: 1, text_item: { text } }],
      },
      base_info,
    } }),
  };
}
