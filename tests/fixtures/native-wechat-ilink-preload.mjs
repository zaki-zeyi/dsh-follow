// Preloaded only in the disposable native-host acceptance process. Replace the
// provider's HTTP response, not the binding, native agent, or browser bridge.
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';

const configPath = process.env.DSH_NATIVE_WECHAT_FIXTURE;
assert.ok(configPath, 'native WeChat fixture requires an explicit configuration file');
const { queueFile, sendsFile, resumeGeneration } = JSON.parse(readFileSync(configPath, 'utf8'));
const provider = 'https://ilinkai.weixin.qq.com';
const ticket = 'native-acceptance-ticket';
const owner = 'native-acceptance-owner';
const token = () => `native-acceptance-token-${logins}`;
const context = index => `native-acceptance-context-${index}`;
const json = (body, status = 200) => Response.json(body, { status });
const originalFetch = globalThis.fetch;
let logins = resumeGeneration ?? 0;

globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (!url.pathname.startsWith('/ilink/bot/') || !/(^|\.)(weixin\.qq\.com|wechat\.com)$/i.test(url.hostname)) {
    return originalFetch(input, init);
  }
  assert.equal(url.origin, provider, 'the iLink fixture must not contact a remote provider');
  const { method, body, headers, signal } = init;
  signal?.throwIfAborted();
  const data = body === undefined ? undefined : JSON.parse(body);
  const requestHeaders = new Headers(headers);
  switch (url.pathname) {
    case '/ilink/bot/get_bot_qrcode':
      assert.equal(method, 'POST');
      assert.equal(url.searchParams.get('bot_type'), '3');
      return json({ qrcode: ticket, qrcode_img_content: `${provider}/fixture/qr` });
    case '/ilink/bot/get_qrcode_status':
      assert.equal(method, 'GET');
      assert.equal(url.searchParams.get('qrcode'), ticket);
      logins++;
      return json({ status: 'confirmed', ilink_user_id: owner, ilink_bot_id: 'native-acceptance-bot', bot_token: token() });
    case '/ilink/bot/msg/notifystart':
      assert.equal(requestHeaders.get('authorization'), `Bearer ${token()}`);
      return json({});
    case '/ilink/bot/getupdates': {
      assert.equal(requestHeaders.get('authorization'), `Bearer ${token()}`);
      const turns = JSON.parse(readFileSync(queueFile, 'utf8'));
      const turn = turns.find(({ generation, index }) => generation === logins && index > Number(data.get_updates_buf || -1));
      if (!turn) return json({ msgs: [] });
      const { index, user } = turn;
      return json({ get_updates_buf: String(index), msgs: [{
        message_type: 1, from_user_id: owner, message_id: index + 1, context_token: context(index),
        item_list: [{ type: 1, text_item: { text: user } }],
      }] });
    }
    case '/ilink/bot/sendmessage': {
      const { to_user_id: to, context_token: route, item_list: items } = data.msg;
      // Log every attempted delivery, even attempts with an incorrect route.
      appendFileSync(sendsFile, JSON.stringify({ generation: logins, route, text: items[0]?.text_item?.text }) + '\n');
      assert.equal(requestHeaders.get('authorization'), `Bearer ${token()}`);
      assert.equal(to, owner);
      assert.equal(items[0]?.type, 1);
      const turns = JSON.parse(readFileSync(queueFile, 'utf8'));
      assert.ok(turns.some(({ index, generation }) => generation === logins && route === context(index)),
        'reply must use the inbound message context');
      if (!resumeGeneration && items[0].text_item.text.startsWith('（2/3）')) return json({errcode:-2});
      return json({});
    }
    default:
      throw new Error(`Unexpected iLink fixture route ${url.pathname}`);
  }
};
