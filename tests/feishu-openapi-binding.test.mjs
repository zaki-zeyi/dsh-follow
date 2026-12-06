import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from '../server/app.mjs';
import { FeishuOpenApiBinding } from '../server/feishu-openapi-binding.mjs';
import { createVolatileFeishuCredentials } from '../server/feishu-openapi-grants.mjs';
import { notificationContext, sendBotNotification } from '../server/notification-context.mjs';
import { fixture } from './helpers.mjs';

const saved = { mode: 'custom', appId: 'cli_fixture123', ownerOpenId: 'ou_fixture', profile: 'original-profile' };
const appSecret = 'disposable-mock-secret';
const replacement = { appId: 'cli_replacement123', ownerOpenId: 'ou_replacement' };
const secretFor = appId => appId === saved.appId ? appSecret : 'disposable-replacement-mock-secret';
const setting = 'feishu-application';
const url = 'https://accounts.feishu.cn/device?user_code=PUBLICFIXTURE';
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function setup(t, { initial = saved, credentials = createVolatileFeishuCredentials(), recycleAvailable = false } = {}) {
  const f = fixture();
  if (initial !== null) f.store.saveSetting(setting, initial);
  let grantOwner = saved.ownerOpenId, grantScopes, authorize, register, begin, registered = saved, registrationOptions;
  const botCalls = [], opened = [];
  function openBinding() {
    const binding = new FeishuOpenApiBinding({
      store: f.store, credentials, recycleAvailable,
      registerApp: async options => {
        registrationOptions = options;
        options.onQRCodeReady({ url: 'https://open.feishu.cn/page/cli?user_code=REGISTRATIONFIXTURE', expireIn: 600 });
        if (register) await register;
        return { client_id: registered.appId, client_secret: secretFor(registered.appId),
          user_info: { open_id: registered.ownerOpenId, tenant_brand: 'feishu' } };
      },
      client: ({ appId, appSecret: secret }) => {
        assert.equal(secret, secretFor(appId));
        return {
          async begin() { if (begin) await begin; return { url, expiresAt: Date.now() + 60_000 }; },
          cancel() {},
          async complete() {
            if (authorize) await authorize;
            return { accessToken: 'fixture-user-token', refreshToken: 'fixture-refresh-token', expiresAt: Date.now() + 600_000,
              refreshExpiresAt: Date.now() + 900_000, scopes: grantScopes ?? binding.scopes };
          },
          async verifySameOwner() { return { openId: grantOwner }; },
        };
      },
      bot: ({ appId, appSecret: secret }) => {
        assert.equal(appId, saved.appId);
        assert.equal(secret, appSecret);
        return { async getBotInfo() { botCalls.push('verify'); }, async sendText(params) { botCalls.push(params); return { messageId: 'om_fixture' }; } };
      },
    });
    opened.push(binding);
    f.service.binding = binding;
    return binding;
  }
  const binding = openBinding();
  t.after(async () => { for (const binding of opened) await binding.close(); await f.close(); });
  return { ...f, binding, credentials, botCalls, openBinding, get registrationOptions() { return registrationOptions; },
    setRegistration(value) { registered = value; }, setOwner(value) { grantOwner = value; }, setScopes(value) { grantScopes = value; },
    delayRegistration(value) { register = value; }, delayBegin(value) { begin = value; }, delayComplete(value) { authorize = value; } };
}

async function stage(binding, options) {
  assert.equal(binding.registration.start(options).transport, 'openapi');
  await binding.registration.work;
  assert.equal(binding.registration.snapshot().status, 'completed');
}

function deferred() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}

const complete = async binding => binding.complete((await binding.start()).flowId);

test('existing HTTP binding flow mints local PNGs, stages the original app and publishes only a same-owner grant', async t => {
  const f = setup(t);
  const listener = createApp(f.service).listen(0, '127.0.0.1');
  await new Promise(resolve => listener.once('listening', resolve));
  try {
    const base = `http://127.0.0.1:${listener.address().port}/api/feishu-`;
    const post = (path, data = {}) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
    const initial = await (await fetch(base + 'binding')).json();
    assert.equal(initial.transport, 'openapi');
    assert.equal(initial.registrationRequired, true);
    assert.equal(initial.appId, saved.appId);
    assert.equal(initial.openId, undefined);
    const registration = await post('registration');
    assert.equal(registration.status, 200);
    assert.equal((await registration.json()).transport, 'openapi');
    await f.binding.registration.work;
    assert.equal(f.registrationOptions.appId, saved.appId);
    assert.deepEqual(f.binding.applicationSnapshot(), saved);
    assert.equal((await f.binding.status()).bound, false);
    assert.equal((await f.binding.status()).registrationRequired, false);
    const flow = await (await post('binding')).json();
    assert.equal(flow.transport, 'openapi');
    assert.equal(flow.authorizationUrl, url);
    assert.ok(!JSON.stringify(flow).includes(appSecret));
    const qr = await fetch(base + 'binding/qr/' + flow.flowId);
    assert.equal(qr.headers.get('cache-control'), 'no-store');
    assert.deepEqual(Buffer.from(await qr.arrayBuffer()).subarray(0, 8), pngSignature);
    const completed = await post('binding/complete', { flowId: flow.flowId });
    assert.equal(completed.status, 200);
    const state = await completed.json();
    assert.equal(state.openId, saved.ownerOpenId);
    assert.equal(state.importReady, true);
    assert.deepEqual(f.binding.applicationSnapshot(), saved);
    assert.doesNotMatch(JSON.stringify(state), /fixture-user-token|fixture-refresh-token|mock-secret/);
    assert.equal(await f.binding.getUserAccessToken(saved), 'fixture-user-token');
    const reloaded = new FeishuOpenApiBinding({ store: f.store, credentials: f.credentials });
    assert.equal((await reloaded.requireBound()).openId, saved.ownerOpenId);
    await reloaded.close();
  } finally {
    listener.closeAllConnections();
    await new Promise(resolve => listener.close(resolve));
  }
});

test('rejects another user or missing scopes without mutating legacy metadata; can re-scan', async t => {
  const f = setup(t);
  await stage(f.binding);
  f.setOwner('ou_other');
  let flow = await f.binding.start();
  await assert.rejects(f.binding.complete(flow.flowId), { status: 428 });
  assert.deepEqual(f.binding.applicationSnapshot(), saved);
  f.setOwner(saved.ownerOpenId);
  f.setScopes([]);
  flow = await f.binding.start();
  await assert.rejects(f.binding.complete(flow.flowId), { status: 428 });
  assert.equal((await f.binding.status()).bound, false);
  f.setScopes(f.binding.scopes.filter(scope => scope !== 'space:document:retrieve'));
  flow = await f.binding.start();
  await assert.rejects(f.binding.complete(flow.flowId), { status: 428 });
  assert.deepEqual(f.binding.applicationSnapshot(), saved);
  f.setScopes(f.binding.scopes.filter(scope => scope !== 'space:document:delete'));
  const bound = await complete(f.binding);
  assert.equal(bound.importReady, true);
  assert.equal(bound.deletionReady, false);
});

test('requires explicit replacement and allocates a separate profile for a legacy app of unknown ownership', async t => {
  const { ownerOpenId, ...legacy } = saved;
  const f = setup(t, { initial: legacy });
  const state = await f.binding.status();
  assert.equal(state.registrationRequired, true);
  assert.equal(state.replacementRequired, true);
  assert.equal(state.openId, undefined);
  assert.throws(() => f.binding.registration.start(), { status: 428, code: 'FEISHU_OPENAPI_REPLACEMENT_REQUIRED' });
  assert.throws(() => f.binding.registration.start({ repairBot: true }), { status: 428 });
  await assert.rejects(f.binding.start(), { status: 428 });
  await stage(f.binding, { replace: true });
  assert.equal(f.registrationOptions.appId, undefined);
  assert.deepEqual(f.binding.applicationSnapshot(), legacy);
  await complete(f.binding);
  assert.equal(f.binding.applicationSnapshot().ownerOpenId, ownerOpenId);
  assert.notEqual(f.binding.applicationSnapshot().profile, legacy.profile);
  await assert.rejects(f.binding.getUserAccessToken(legacy), { status: 428 });

  const malformed = setup(t, { initial: { ...legacy, profile: '../invalid' } });
  assert.throws(() => malformed.binding.registration.start({ replace: true }), { status: 428 });
  assert.equal(malformed.registrationOptions, undefined);
});

test('default and bot repair require the selected app and owner; replacement cannot share a repair flow', async t => {
  const f = setup(t);
  f.setRegistration(replacement);
  f.binding.registration.start();
  await f.binding.registration.work;
  assert.equal(f.registrationOptions.appId, saved.appId);
  assert.equal(f.binding.registration.snapshot().status, 'failed');
  f.setRegistration({ appId: saved.appId, ownerOpenId: replacement.ownerOpenId });
  f.binding.registration.start();
  await f.binding.registration.work;
  assert.equal(f.binding.registration.snapshot().status, 'failed');
  assert.throws(() => f.binding.registration.start({ repairBot: true, replace: true }), { status: 409 });
  f.binding.registration.start({ repairBot: true });
  await f.binding.registration.work;
  const repair = f.binding.registration.snapshot();
  assert.equal(repair.updatingApp, true);
  assert.equal(repair.appId, saved.appId);
  assert.equal(repair.status, 'failed');
  assert.deepEqual(f.binding.applicationSnapshot(), saved);
});

test('replacing either app or owner requires independent consent and recovers prior profiles across binding reloads', async t => {
  const f = setup(t);
  f.setRegistration(replacement);
  await stage(f.binding, { replace: true });
  assert.equal(f.registrationOptions.appId, undefined);
  assert.deepEqual(f.binding.applicationSnapshot(), saved);
  await assert.rejects(complete(f.binding), { status: 428 });
  assert.deepEqual(f.binding.applicationSnapshot(), saved);
  f.setOwner(replacement.ownerOpenId);
  await complete(f.binding);
  const switched = f.binding.applicationSnapshot();
  assert.equal(switched.appId, replacement.appId);
  assert.equal(switched.ownerOpenId, replacement.ownerOpenId);
  assert.notEqual(switched.profile, saved.profile);
  await assert.rejects(f.binding.getUserAccessToken(saved), { status: 428 });
  await assert.rejects(notificationContext(f.service, { id: 'prior-task', feishuApp: saved }), { code: 'BINDING_CHANGED' });
  // Selected app metadata is the only settings write; no profiles or credentials
  // for other identities are copied into SQLite.
  const dbSettings = f.store.db.prepare('SELECT key, body FROM settings').all();
  assert.deepEqual(dbSettings.map(row => row.key), [setting]);
  assert.deepEqual(JSON.parse(dbSettings[0].body), switched);

  await f.binding.close();
  const binding = f.openBinding();
  assert.equal((await binding.status()).openId, replacement.ownerOpenId);
  f.setRegistration({ appId: saved.appId, ownerOpenId: replacement.ownerOpenId });
  await stage(binding, { replace: true });
  await complete(binding);
  const differentOwner = binding.applicationSnapshot();
  assert.equal(differentOwner.appId, saved.appId);
  assert.notEqual(differentOwner.profile, saved.profile);
  assert.notEqual(differentOwner.profile, switched.profile);

  f.setRegistration(saved);
  f.setOwner(saved.ownerOpenId);
  await stage(binding, { replace: true });
  await complete(binding);
  assert.deepEqual(binding.applicationSnapshot(), saved);
  f.setRegistration(replacement);
  f.setOwner(replacement.ownerOpenId);
  await stage(binding, { replace: true });
  await complete(binding);
  assert.deepEqual(binding.applicationSnapshot(), switched);
});

test('consent-only retry is distinguished from initial registration or a keyring outage', async t => {
  const f = setup(t);
  await f.credentials.modify(`${saved.appId}:${saved.ownerOpenId}`, () => ({ appId: saved.appId, ownerOpenId: saved.ownerOpenId, appSecret }));
  const status = await f.binding.status();
  assert.equal(status.bound, false);
  assert.equal(status.registrationRequired, false);
  assert.equal((await f.binding.start({ rebind: true })).transport, 'openapi');
  assert.equal(f.registrationOptions, undefined);
  await f.credentials.modify(`${saved.appId}:${saved.ownerOpenId}`, record => ({ ...record,
    accessToken: 'mock-existing-user-token', expiresAt: Date.now() + 600_000,
    scopes: f.binding.scopes.filter(scope => scope !== 'space:document:retrieve'),
  }));
  const reduced = await f.binding.status();
  assert.equal(reduced.bound, false);
  assert.deepEqual(reduced.missingScopes, ['space:document:retrieve']);
  assert.equal(reduced.registrationRequired, false);
  await assert.rejects(f.binding.getUserAccessToken(saved), { status: 428 });
  const locked = setup(t, { credentials: { async modify() { throw new Error(appSecret); } } });
  const error = await locked.binding.status();
  assert.equal(error.available, false);
  assert.equal(error.registrationRequired, false);
  assert.doesNotMatch(JSON.stringify(error), /mock-secret/);
});

test('first registration selects no app until the personal grant has been saved', async t => {
  const f = setup(t, { initial: null });
  await stage(f.binding);
  assert.deepEqual(f.binding.applicationSnapshot(), { mode: 'default' });
  const flow = await f.binding.start();
  await f.binding.complete(flow.flowId);
  assert.match(f.binding.applicationSnapshot().profile, /^research-/);
  assert.equal(f.binding.applicationSnapshot().ownerOpenId, saved.ownerOpenId);
});

test('unavailable keyring and stale personal authorization never commit binding', async t => {
  const locked = setup(t, { credentials: { async modify() { throw new Error('raw mock-secret'); } } });
  await stage(locked.binding);
  const first = await locked.binding.start();
  await assert.rejects(locked.binding.complete(first.flowId), error => error.status === 503 && !error.message.includes('mock-secret'));
  assert.deepEqual(locked.binding.applicationSnapshot(), saved);

  const f = setup(t);
  await stage(f.binding);
  let release;
  f.delayComplete(new Promise(resolve => { release = resolve; }));
  const second = await f.binding.start();
  const completion = assert.rejects(f.binding.complete(second.flowId), { status: 409 });
  const newSelection = { ...saved, appId: 'cli_otherApp' };
  f.store.saveSetting(setting, newSelection);
  release();
  await completion;
  assert.deepEqual(f.binding.applicationSnapshot(), newSelection);
  await assert.rejects(f.binding.getUserAccessToken(saved), { status: 428 });
});

test('cancelling a staged replacement invalidates pending consent and preserves the authorized original app', async t => {
  const f = setup(t);
  await stage(f.binding);
  await complete(f.binding);
  f.setRegistration(replacement);
  f.setOwner(replacement.ownerOpenId);
  await stage(f.binding, { replace: true });
  const waiting = deferred();
  f.delayComplete(waiting.promise);
  const flow = await f.binding.start();
  const completion = assert.rejects(f.binding.complete(flow.flowId), { status: 409 });
  f.binding.registration.cancel();
  waiting.release();
  await completion;
  assert.throws(() => f.binding.qr(flow.flowId), { status: 404 });
  assert.deepEqual(f.binding.registration.snapshot(), { transport: 'openapi', status: 'idle' });
  assert.deepEqual(f.binding.applicationSnapshot(), saved);
  assert.equal((await f.binding.start()).openId, saved.ownerOpenId);
});

test('selection changes during SDK registration or QR creation invalidate the staged candidate', async t => {
  const f = setup(t);
  const changed = { ...saved, profile: 'different-profile' };
  f.setRegistration(replacement);
  const registration = deferred();
  f.delayRegistration(registration.promise);
  f.binding.registration.start({ replace: true });
  f.store.saveSetting(setting, changed);
  registration.release();
  await f.binding.registration.work;
  assert.equal(f.binding.registration.snapshot().status, 'failed');
  await assert.rejects(f.binding.start(), { status: 428 });
  assert.deepEqual(f.binding.applicationSnapshot(), changed);

  await stage(f.binding, { replace: true });
  const begin = deferred();
  f.delayBegin(begin.promise);
  const started = assert.rejects(f.binding.start(), { status: 409 });
  f.store.saveSetting(setting, saved);
  begin.release();
  await started;
  assert.deepEqual(f.binding.applicationSnapshot(), saved);
  f.store.saveSetting(setting, changed);
  await assert.rejects(f.binding.start(), { status: 428 });
});

test('recycle capability is ready only when the runtime supplies it and the original actor consents', async t => {
  const f = setup(t, { recycleAvailable: true });
  await stage(f.binding);
  await f.binding.complete((await f.binding.start()).flowId);
  assert.equal((await f.binding.status()).deletionReady, true);
  f.setScopes(f.binding.scopes.filter(scope => scope !== 'space:document:delete'));
  await f.binding.complete((await f.binding.start({ rebind: true })).flowId);
  assert.equal((await f.binding.status()).deletionReady, false);
});

test('connection check verifies live user and bot identity without sending a message', async t => {
  const f = setup(t);
  await stage(f.binding);
  await f.binding.complete((await f.binding.start()).flowId);
  const checked = await f.binding.connectionMonitor.check();
  assert.equal(checked.status, 'ok');
  assert.equal(checked.appId, saved.appId);
  assert.ok(checked.durationMs >= 0);
  assert.deepEqual(checked.checks.map(c => [c.phase, c.code]), [['user_authorization', 'OK'], ['bot_identity', 'OK']]);
  assert.deepEqual(f.botCalls, ['verify']);
  f.setOwner('ou_other');
  const mismatched = await f.binding.connectionMonitor.check();
  assert.equal(mismatched.status, 'error');
  assert.deepEqual(mismatched.checks.map(c => c.phase), ['user_authorization']);
  assert.deepEqual(f.botCalls, ['verify']);
  assert.doesNotMatch(JSON.stringify(checked) + JSON.stringify(mismatched), /mock-secret|fixture-user-token|ou_other/);
});

test('the bot uses only the same app and original recipient, even for explicit retry', async t => {
  const f = setup(t);
  await stage(f.binding);
  const flow = await f.binding.start();
  await f.binding.complete(flow.flowId);
  const task = { id: 'task-stable-uuid', feishuApp: saved };
  const selected = await notificationContext(f.service, task, { currentUser: true });
  assert.equal(await sendBotNotification(f.binding, selected.application, selected.recipient, 'synthetic note', selected.idempotencyKey), 'om_fixture');
  assert.deepEqual(f.botCalls, ['verify', { openId: saved.ownerOpenId, text: 'synthetic note', uuid: task.id }]);
  await assert.rejects(notificationContext(f.service, { ...task, notificationRecipient: 'ou_other' }, { currentUser: true }), { code: 'BINDING_CHANGED' });
  assert.equal(f.botCalls.length, 2);
});
