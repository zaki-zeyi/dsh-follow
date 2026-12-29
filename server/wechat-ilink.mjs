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
      const notConnected = ['ENETDOWN','ENETUNREACH','EHOSTUNREACH','ENOTFOUND','EAI_AGAIN','ECONNREFUSED','UND_ERR_CONNECT_TIMEOUT'].includes(error.cause?.code);
      throw Object.assign(new Error('WeChat network unavailable'), { transient: true, notConnected, cause: error });
    });
    const mime=response.headers?.get?.('content-type')?.split(';')[0]?.trim().toLowerCase();
    const responseType=!mime?'missing':mime==='application/json'||mime.endsWith('+json')?'json':
      mime==='text/html'?'html':mime==='text/plain'?'text':'other';
    let parseState='parsed';
    const result = await response.json().catch(error => {
      parseState=error instanceof SyntaxError?'invalid_json':error.name==='TimeoutError'?'timeout':'interrupted';
      if (response.ok) throw Object.assign(error, { httpStatus: response.status,
        ackState:error.name==='TimeoutError'?'timeout':error instanceof SyntaxError?'invalid_json':'body_interrupted',
        sendStage:'response_body',responseType,parseState });
    });
    const numeric = value => /^-?\d{1,10}$/.test(String(value)) && ['number','string'].includes(typeof value) ? Number(value) : undefined;
    const responseInfo={httpStatus:response.status,responseType,parseState};
    const codes = { ...responseInfo, ret:numeric(result?.ret), errcode:numeric(result?.errcode) };
    if (!response.ok) throw Object.assign(new Error('WeChat request failed'), { ...codes,sendStage:'http_response',
      expired: [401, 403].includes(response.status), transient: response.status >= 500,
      rejected: [400,401,403,404,405,413,415,422,429].includes(response.status) });
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw Object.assign(new Error('Invalid WeChat response'), {...responseInfo,ackState:'invalid_body'});
    if (['ret','errcode'].some(key => key in result && codes[key] === undefined))
      throw Object.assign(new Error('Invalid WeChat response code'), {...responseInfo,ackState:'invalid_code'});
    if (codes.ret || codes.errcode) throw Object.assign(new Error('WeChat rejected the request'), {
      ...codes, expired: [codes.ret,codes.errcode].includes(-14), rejected: true });
    // An empty response does not confirm a context-free first delivery.
    if (path === 'sendmessage' && !body.msg.context_token && codes.ret !== 0 && codes.errcode !== 0)
      throw Object.assign(new Error('Unconfirmed WeChat send'), {...responseInfo,ackState:'missing_code'});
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
        message_type: 2, message_state: 2, context_token: account.context || undefined,
        item_list: [{ type: 1, text_item: { text } }],
      },
      base_info,
    } }),
  };
}
