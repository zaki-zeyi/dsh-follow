import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FeishuOpenApiAuth } from '../server/feishu-openapi-auth.mjs';

const appId = 'cli_test123', appSecret = 'fixture-app-secret';
const scope = 'auth:user.id:read offline_access';
const url = 'https://accounts.feishu.cn/oauth/fixture';
const device = { verification_uri: url, user_code: 'ABCD-1234', device_code: 'fixture-private-code' };
const grant = { access_token: 'fixture-access', refresh_token: 'fixture-refresh', token_type: 'bEaReR',
  expires_in: 100, refresh_token_expires_in: 200 };
const owner = { code: 0, data: { open_id: 'ou_fixture' } };
const tokenUrl = 'https://accounts.feishu.cn/oauth/v3/token';
const start = 1_000_000;

function fixture(responses, { advanceOnWait = true } = {}) {
  const calls = [], waited = [];
  let ms = start;
  const client = new FeishuOpenApiAuth({ appId, appSecret,
    now: () => ms,
    wait: async duration => { waited.push(duration); if (advanceOnWait) ms += duration; },
    fetch(target, { method, redirect, headers, body }) {
      calls.push({ target, method, redirect, headers, body });
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return response instanceof Response ? response : Response.json(response);
    },
  });
  return { client, calls, waited, advance: duration => { ms += duration; } };
}

const fault = (code, phase) => error => {
  assert.deepEqual(error, { code, phase });
  return true;
};

test('begin returns only validated public details and a client-local handle', async () => {
  const { client, calls } = fixture([{ ...device, expires_in: 9_000, interval: 9_000 }]);
  const authorization = await client.begin(scope);
  assert.deepEqual(authorization, { url, userCode: 'ABCD-1234', expiresAt: start + 600_000, intervalMs: 600_000 });
  assert.equal(Object.isFrozen(authorization), true);
  assert.deepEqual(calls[0], { target: 'https://accounts.feishu.cn/oauth/v1/device_authorization', method: 'POST', redirect: 'error',
    headers: { Authorization: `Basic ${Buffer.from(`${appId}:${appSecret}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: appId, scope }) });
  await assert.rejects(client.complete({ ...authorization }), fault('INVALID_DEVICE_SESSION', 'authorize'));
  await assert.rejects(fixture([]).client.complete(authorization), fault('INVALID_DEVICE_SESSION', 'authorize'));
  await assert.rejects(client.complete(authorization), fault('SCAN_EXPIRED', 'authorize'));
  assert.equal(calls.length, 1, 'must not shorten the server interval to force a poll');
});

test('device exchange is single flight; pending and slow_down wait before the next form request', async () => {
  const { client, calls, waited } = fixture([device, { error: 'authorization_pending' }, { error: 'slow_down' }, grant]);
  const authorization = await client.begin(scope);
  const first = client.complete(authorization);
  assert.strictEqual(client.complete(authorization), first);
  const issuedAt = start + 20_000;
  assert.deepEqual(await first, { accessToken: grant.access_token, refreshToken: grant.refresh_token,
    expiresAt: issuedAt + 100_000, refreshExpiresAt: issuedAt + 200_000 });
  assert.strictEqual(client.complete(authorization), first);
  assert.deepEqual(waited, [5000, 5000, 10_000]);
  assert.equal(calls.length, 4);
  for (const call of calls.slice(1)) {
    assert.deepEqual(call, { target: tokenUrl, method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: device.device_code,
        client_id: appId, client_secret: appSecret,
      }) });
  }
});

test('polling stops at the deadline, even when an injected clock does not advance', async () => {
  const { client, waited, calls } = fixture([{ ...device, interval: 1, expires_in: 3 },
    { error: 'authorization_pending' }, { error: 'authorization_pending' }], { advanceOnWait: false });
  await assert.rejects(client.complete(await client.begin(scope)), fault('SCAN_EXPIRED', 'authorize'));
  assert.deepEqual(waited, [1000, 1000]);
  assert.equal(calls.length, 3);

  const expired = fixture([device]);
  const authorization = await expired.client.begin(scope);
  expired.advance(240_000);
  await assert.rejects(expired.client.complete(authorization), fault('SCAN_EXPIRED', 'authorize'));
  assert.deepEqual(expired.waited, []);
  assert.equal(expired.calls.length, 1);
});

test('cancellation rejects a late device response and invalidates the handle', async () => {
  let started, finish;
  const requestStarted = new Promise(resolve => { started = resolve; });
  const response = new Promise(resolve => { finish = resolve; });
  const client = new FeishuOpenApiAuth({ appId, appSecret, now: () => start, wait: async () => {}, fetch(target, { signal }) {
    if (target !== tokenUrl) return Response.json(device);
    started(signal);
    return response;
  } });
  const authorization = await client.begin(scope);
  const rejected = assert.rejects(client.complete(authorization), fault('SCAN_CANCELLED', 'authorize'));
  const signal = await requestStarted;
  client.cancel(authorization);
  assert.equal(signal.aborted, true);
  finish(Response.json(grant));
  await rejected;
  await assert.rejects(client.complete(authorization), fault('INVALID_DEVICE_SESSION', 'authorize'));
});

test('untrusted verification URLs and malformed manual codes are rejected without exposing the payload', async () => {
  for (const response of [
    { ...device, verification_uri: 'https://accounts.feishu.cn@other.example/oauth' },
    { ...device, verification_uri: 'https://open.feishu.cn:8443/oauth' },
    { ...device, user_code: 'code containing whitespace' },
  ]) {
    const { client, calls } = fixture([response]);
    await assert.rejects(client.begin(scope), fault('DEVICE_START_REJECTED', 'device'));
    assert.equal(calls.length, 1);
  }
  const { client } = fixture([{ ...device, interval: -1 }]);
  await assert.rejects(client.begin(scope), fault('INVALID_DEVICE_DEADLINE', 'device'));
});

test('refresh posts JSON and same-owner verification uses only user_info', async () => {
  const accessToken = 'fixture-rotated-access';
  const { client, calls } = fixture([owner, { access_token: accessToken, refresh_token: 'fixture-rotated-refresh', token_type: 'Bearer' },
    owner, { code: 0, data: { open_id: 'ou_another' } }]);
  const { openId } = await client.getUserInfo(grant.access_token);
  assert.equal(openId, 'ou_fixture');
  assert.deepEqual(await client.refresh(grant.refresh_token), { accessToken, refreshToken: 'fixture-rotated-refresh',
    expiresAt: undefined, refreshExpiresAt: undefined });
  assert.deepEqual(await client.verifySameOwner(accessToken, openId), { openId });
  await assert.rejects(client.verifySameOwner(accessToken, 'ou_fixture'), fault('IDENTITY_CHANGED', 'refresh_identity'));
  const [initialIdentity, refresh, refreshedIdentity] = calls;
  assert.deepEqual(initialIdentity, { target: 'https://open.feishu.cn/open-apis/authen/v1/user_info', method: 'GET', redirect: 'error',
    headers: { Authorization: `Bearer ${grant.access_token}` }, body: undefined });
  assert.deepEqual(refresh, { target: tokenUrl, method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ grant_type: 'refresh_token', client_id: appId, client_secret: appSecret, refresh_token: grant.refresh_token }) });
  assert.deepEqual(refreshedIdentity, { ...initialIdentity, headers: { Authorization: `Bearer ${accessToken}` } });
});

test('refresh never downgrades a token type, reuses a missing token, or exposes upstream errors', async () => {
  for (const [response, code] of [
    [{ ...grant, token_type: 'DPoP' }, 'TOKEN_TYPE_UNSUPPORTED'],
    [{ ...grant, token_type: undefined }, 'TOKEN_TYPE_UNSUPPORTED'],
    [{ ...grant, refresh_token: undefined }, 'NO_REFRESH_TOKEN'],
    [Response.json({ error: 'invalid_grant', error_description: appSecret }, { status: 400 }), 'AUTHORIZATION_REJECTED'],
    [new Error(appSecret), 'NETWORK_OR_INVALID_RESPONSE'],
  ]) {
    const { client, calls } = fixture([response]);
    await assert.rejects(client.refresh(grant.refresh_token), fault(code, 'refresh'));
    assert.equal(calls.length, 1);
  }
});
