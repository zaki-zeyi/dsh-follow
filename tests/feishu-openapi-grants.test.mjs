import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FeishuOpenApiGrants, createVolatileFeishuCredentials } from '../server/feishu-openapi-grants.mjs';
import { FeishuDocumentsOpenApi } from '../server/feishu-documents-openapi.mjs';

const app = { appId: 'cli_testFixture', ownerOpenId: 'ou_bound' };
const secret = 'mock-app-secret';
const first = { accessToken: 'mock-first', refreshToken: 'mock-rotate-once', expiresAt: 100_000, refreshExpiresAt: 200_000 };
const second = { accessToken: 'mock-second', refreshToken: 'mock-new-refresh', expiresAt: 300_000, refreshExpiresAt: 400_000 };

function fixture(credentials = createVolatileFeishuCredentials(), overrides = {}) {
  let time = 1;
  const calls = [];
  const deps = { credentials, now: () => time, client: options => ({
    async verifySameOwner(accessToken, openId) { calls.push(['verify', accessToken, openId]); return { openId }; },
    async refresh(refreshToken) {
      assert.deepEqual(options, { appId: app.appId, appSecret: secret });
      calls.push(['rotate', refreshToken]);
      return second;
    },
    ...overrides,
  }) };
  const vault = new FeishuOpenApiGrants(deps);
  return { vault, calls, deps, advance() { time = 50_000; } };
}

const requiresAuthorization = error => error.status === 428 && error.code === 'FEISHU_OPENAPI_REAUTHORIZE';
const storeUnavailable = error => error.status === 503 && error.code === 'FEISHU_OPENAPI_CREDENTIAL_STORE';

test('a verified account uses its own grant; concurrent requests share the one-time refresh', async () => {
  const f = fixture();
  await f.vault.authorize(app, secret, first);
  assert.equal(await f.vault.getUserAccessToken(app), first.accessToken);
  await assert.rejects(f.vault.getUserAccessToken({ ...app, ownerOpenId: 'ou_other' }), requiresAuthorization);
  f.advance();
  const tokens = await Promise.all(Array.from({ length: 5 }, () => f.vault.getUserAccessToken(app)));
  assert.ok(tokens.every(value => value === second.accessToken));
  assert.deepEqual(f.calls, [
    ['verify', first.accessToken, app.ownerOpenId], ['rotate', first.refreshToken], ['verify', second.accessToken, app.ownerOpenId],
  ]);
  assert.equal(await new FeishuOpenApiGrants(f.deps).getUserAccessToken(app), second.accessToken);
  await f.vault.forget(app);
  await assert.rejects(f.vault.getUserAccessToken(app), requiresAuthorization);
});

test('document readback uses the verified user grant, not an alternate account', async () => {
  const f = fixture();
  await f.vault.authorize(app, secret, first);
  f.advance();
  let reads = 0;
  const documents = new FeishuDocumentsOpenApi(application => f.vault.getUserAccessToken(application), {
    fetch(url, options) {
      reads++;
      assert.equal(url, 'https://open.feishu.cn/open-apis/docs_ai/v1/documents/testDoc/fetch');
      assert.equal(options.headers.Authorization, `Bearer ${second.accessToken}`);
      return Response.json({ code: 0, data: { document: { content: '<title>Fixture</title>', revision_id: 3 } } });
    },
  });
  const url = 'https://fixture.feishu.cn/docx/testDoc';
  await assert.rejects(documents.read({ ...app, ownerOpenId: 'ou_other' }, url), { status: 428 });
  assert.equal((await documents.read(app, url)).revision, 3);
  assert.equal(reads, 1);
});

test('incomplete grants and personal authorization from a different account cannot be stored', async () => {
  const f = fixture(undefined, { async verifySameOwner() { return { openId: 'ou_wrong' }; } });
  await assert.rejects(f.vault.authorize(app, secret, first), requiresAuthorization);
  await assert.rejects(f.vault.authorize(app, secret, { ...first, refreshExpiresAt: undefined }), requiresAuthorization);
  await assert.rejects(f.vault.getUserAccessToken(app), requiresAuthorization);
});

test('an ambiguous refresh consumes the stored intent, even across vault instances', async () => {
  let attempts = 0;
  const f = fixture(undefined, { async refresh() { attempts++; throw new Error(`network detail ${secret}`); } });
  await f.vault.authorize(app, secret, first);
  f.advance();
  await assert.rejects(f.vault.getUserAccessToken(app), error => requiresAuthorization(error) && !error.message.includes(secret));
  await assert.rejects(new FeishuOpenApiGrants(f.deps).getUserAccessToken(app), requiresAuthorization);
  assert.equal(attempts, 1);
});

test('after a successful network refresh, a failed credential commit never returns the new grant or replays the old one', async () => {
  const memory = createVolatileFeishuCredentials(), calls = [];
  const { vault, deps, advance } = fixture({ modify(key, change) {
    return memory.modify(key, current => {
      const next = change(current);
      if (next?.accessToken === second.accessToken) throw new Error(`write error ${secret}`);
      return next;
    });
  } }, { async refresh() { calls.push('refresh'); return second; } });
  await vault.authorize(app, secret, first);
  advance();
  await assert.rejects(vault.getUserAccessToken(app), error => storeUnavailable(error) && !error.message.includes(secret));
  await assert.rejects(new FeishuOpenApiGrants(deps).getUserAccessToken(app), error => error.code === 'FEISHU_OPENAPI_REFRESH_PENDING');
  assert.deepEqual(calls, ['refresh']);
});

test('a late refresh cannot replace a newly verified grant', async () => {
  let started, finish;
  const arrived = new Promise(resolve => { started = resolve; });
  const response = new Promise(resolve => { finish = resolve; });
  const f = fixture(undefined, { async refresh() { started(); return response; } });
  await f.vault.authorize(app, secret, first);
  f.advance();
  const rotating = f.vault.getUserAccessToken(app);
  const rejection = assert.rejects(rotating, requiresAuthorization);
  await arrived;
  const replacement = { ...second, accessToken: 'mock-manual-reauthorization' };
  await f.vault.authorize(app, secret, replacement);
  finish(second);
  await rejection;
  assert.equal(await f.vault.getUserAccessToken(app), replacement.accessToken);
});
