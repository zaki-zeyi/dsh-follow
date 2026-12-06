import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { FeishuOpenApiBot } from '../server/feishu-openapi-bot.mjs';

const appId = 'cli_fixture123';
const appSecret = 'private-app-secret';
const tenantToken = 't-private-tenant-token';
const privateDetail = 'private-upstream-detail';
const api = 'https://open.feishu.cn/open-apis';
const tenantUrl = `${api}/auth/v3/tenant_access_token/internal`;
const infoUrl = `${api}/bot/v3/info`;
const sendUrl = `${api}/im/v1/messages?receive_id_type=open_id`;
const message = { openId: 'ou_recipient123', text: '私密报告\n"季度总结"', uuid: '8BF7A04D-42B6-4DAA-AAB1-CCFB7F487047' };
const bot = { activate_status: 2, open_id: 'ou_bot123', app_name: '飞书机器人', avatar_url: 'https://example.com/private' };
const received = token => Response.json({ code: 0, tenant_access_token: token ?? tenantToken, expire: 7200 });
const sent = () => Response.json({ code: 0, data: { message_id: 'om_fixture123', body: { content: message.text } } });

function fixture(responses, options = {}) {
  const calls = [];
  const client = new FeishuOpenApiBot({ appId, appSecret, ...options, fetch: async (url, request) => {
    calls.push({ url, ...request, body: request.body === undefined ? undefined : JSON.parse(request.body) });
    const response = responses.shift();
    if (typeof response === 'function') return response(request);
    if (response instanceof Error) throw response;
    return response;
  } });
  return { client, calls };
}

function sanitized(code, phase) {
  return error => {
    assert.equal(error.code, code);
    assert.equal(error.phase, phase);
    assert.equal(error.cause, undefined);
    for (const value of [appId, appSecret, tenantToken, privateDetail, message.openId, message.text, message.uuid]) {
      assert.ok(!inspect(error).includes(value));
    }
    return true;
  };
}

const jsonHeaders = { 'Content-Type': 'application/json; charset=utf-8' };
const bearer = { Authorization: `Bearer ${tenantToken}` };
const exchange = { url: tenantUrl, method: 'POST', headers: jsonHeaders, body: { app_id: appId, app_secret: appSecret } };

test('Bot info and direct text use only the fixed official tenant and bot endpoints', async () => {
  const { client, calls } = fixture([received(), Response.json({ code: 0, bot }), received(), sent()], {
    apiBase: 'https://other.example', accessToken: 'u-should-not-be-used',
  });
  assert.deepEqual(await client.getBotInfo(), { openId: 'ou_bot123', appName: '飞书机器人' });
  assert.deepEqual(await client.sendText(message), { messageId: 'om_fixture123' });
  assert.ok(!inspect(client, { showHidden: true }).includes(appSecret));
  assert.equal(client.getTenantToken, undefined);
  assert.deepEqual(calls.map(({ signal, redirect, ...request }) => {
    assert.ok(signal instanceof AbortSignal);
    assert.equal(redirect, 'error');
    return request;
  }), [exchange, { url: infoUrl, method: 'GET', headers: bearer, body: undefined }, exchange, {
    url: sendUrl, method: 'POST', headers: { ...bearer, ...jsonHeaders },
    body: { receive_id: message.openId, msg_type: 'text', content: JSON.stringify({ text: message.text }), uuid: message.uuid },
  }]);
  assert.equal(calls[0].signal, calls[1].signal);
  assert.equal(calls[2].signal, calls[3].signal);
});

test('No credentials or messages are sent when local input is invalid', async () => {
  assert.throws(() => new FeishuOpenApiBot({ appId: 'wrong', appSecret }), sanitized('INVALID_APP_CREDENTIALS', 'input'));
  assert.throws(() => new FeishuOpenApiBot({ appId, appSecret: `${appSecret}\n` }), sanitized('INVALID_APP_CREDENTIALS', 'input'));
  const { client, calls } = fixture([]);
  for (const input of [
    { ...message, openId: 'oc_chat123' },
    { ...message, openId: 'ou_recipient?receive_id_type=chat_id' },
    { ...message, text: '  ' },
    { ...message, uuid: 'x'.repeat(51) },
    { ...message, uuid: undefined },
  ]) {
    await assert.rejects(client.sendText(input), sanitized('INVALID_BOT_MESSAGE', 'input'));
  }
  assert.deepEqual(calls, []);
});

test('A rejected tenant exchange never reaches a bot endpoint or falls back to another credential', async () => {
  for (const reply of [
    new Error(`${privateDetail} ${appSecret}`),
    Response.redirect('https://other.example', 307),
    Response.json({ code: 999, msg: `${privateDetail} ${appSecret}`, tenant_access_token: tenantToken }),
    Response.json({ code: 0, tenant_access_token: tenantToken }, { status: 403 }),
    Response.json({ tenant_access_token: tenantToken }),
    Response.json({ code: 0, access_token: 'u-wrong', app_access_token: 'a-wrong' }),
    Response.json({ code: 0, data: { tenant_access_token: tenantToken } }),
    received(`${tenantToken}\r\nX-New-Header: injected`),
  ]) {
    const { client, calls } = fixture([reply]);
    await assert.rejects(client.sendText(message), sanitized('BOT_UNAVAILABLE', 'tenant_token'));
    assert.deepEqual(calls.map(call => call.url), [tenantUrl]);
  }
});

test('Bot info must confirm identity using the service-defined bot envelope', async () => {
  for (const reply of [
    Response.json({ code: 42, msg: privateDetail, bot }),
    Response.json({ code: 0, data: bot }),
    Response.json({ code: 0, bot: { ...bot, open_id: 'un_not_open_id' } }),
    Response.json({ code: 0, bot: { ...bot, activate_status: 1 } }),
  ]) {
    const { client, calls } = fixture([received(), reply]);
    await assert.rejects(client.getBotInfo(), sanitized('BOT_UNAVAILABLE', 'bot_info'));
    assert.deepEqual(calls.map(call => call.url), [tenantUrl, infoUrl]);
  }
});

test('An unconfirmed send is sanitized and is never retried internally', async () => {
  for (const reply of [
    new Error(`${tenantToken} ${message.text} ${privateDetail}`),
    Response.json({ code: 230013, msg: message.text, data: { message_id: 'om_ignored' } }),
    Response.json({ code: 0, data: { message_id: 'om_ignored' } }, { status: 403 }),
    Response.json({ code: 0, message_id: 'om_not_nested' }),
    Response.json({ code: 0, data: { message_id: ' ' } }),
    new Response(`invalid JSON: ${privateDetail}`),
  ]) {
    const { client, calls } = fixture([received(), reply, received(), sent()]);
    await assert.rejects(client.sendText(message), sanitized('BOT_SEND_UNCONFIRMED', 'send'));
    assert.deepEqual(calls.map(call => call.url), [tenantUrl, sendUrl]);
    assert.deepEqual(await client.sendText(message), { messageId: 'om_fixture123' });
    assert.deepEqual(calls.filter(call => call.url === sendUrl).map(call => call.body.uuid), [message.uuid, message.uuid]);
  }
});

test('Aborting prevents a bot request and does not disclose the abort reason', async () => {
  const controller = new AbortController();
  const { client, calls } = fixture([() => {
    controller.abort(new Error(privateDetail));
    return received();
  }]);
  await assert.rejects(client.getBotInfo({ signal: controller.signal }), sanitized('BOT_UNAVAILABLE', 'tenant_token'));
  await assert.rejects(client.sendText({ ...message, signal: controller.signal }), sanitized('BOT_UNAVAILABLE', 'tenant_token'));
  assert.deepEqual(calls.map(call => call.url), [tenantUrl]);
});
