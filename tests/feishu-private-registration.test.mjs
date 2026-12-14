import test from 'node:test';
import assert from 'node:assert/strict';
import { FeishuBinding } from '../server/feishu-binding.mjs';
import { applicationRunner, registrationRunner } from './fixtures/fake-feishu-application.mjs';
import { fixture } from './helpers.mjs';

test('补登记私聊权限固定当前扫码应用，且必须由原登记人确认', async () => {
  const f = fixture(), cli = applicationRunner();
  const app = { mode: 'custom', appId: 'cli_testreports', profile: 'research-test', ownerOpenId: 'ou_owner' };
  let wrongUrl = false;
  const sdk = registrationRunner({ customizeUrl(url) {
    url.pathname = '/page/launcher';
    url.searchParams.set('tp', 'sdk');
    url.searchParams.set('addons', 'encoded-test-addons');
    if (wrongUrl) url.searchParams.set('clientID', 'cli_otherapp');
  } });
  const binding = new FeishuBinding({ store: f.store, privateChat: true, run: cli.run, registerApp: sdk.registerApp });
  cli.profiles.set(app.profile, { appId: app.appId, bound: true, openId: app.ownerOpenId });
  try {
    f.store.saveSetting('feishu-application', { mode: 'custom', appId: app.appId, profile: app.profile });
    assert.equal((await binding.status()).canRepairPrivateChat, undefined);
    assert.throws(() => binding.registration.start({ repairPrivateReports: true }), /只允许为当前已扫码登记/);
    assert.equal(sdk.pending.length, 0);
    f.store.saveSetting('feishu-application', app);
    assert.equal((await binding.status()).canRepairPrivateChat, true);
    assert.equal((await binding.status()).privateChatPermissionMissing, undefined);
    binding.privateChatPermissionIssue = { ...app, ownerOpenId: 'ou_another' };
    assert.equal((await binding.status()).privateChatPermissionMissing, undefined);
    binding.privateChatPermissionIssue = app;
    assert.equal((await binding.status()).privateChatPermissionMissing, true);
    wrongUrl = true;
    binding.registration.start({ repairPrivateReports: true });
    await binding.registration.work;
    assert.equal(binding.registration.snapshot().status, 'failed');
    assert.ok(!cli.calls.some(c => c.args.includes('qrcode')));
    wrongUrl = false;
    binding.registration.start({ repairPrivateReports: true });
    const options = sdk.pending.at(-1).options;
    assert.equal(options.appId, app.appId);
    assert.deepEqual(options.addons, { preset: false, scopes: { tenant: ['im:message.p2p_msg:readonly'] },
      events: { items: { tenant: ['im.message.receive_v1'] } } });
    assert.equal(options.appPreset, undefined);
    sdk.approve(app.appId, 'ou_other');
    await binding.registration.work;
    assert.equal(binding.registration.snapshot().status, 'failed');
    assert.deepEqual(binding.applicationSnapshot(), app);
    binding.registration.start({ repairPrivateReports: true });
    sdk.approve(app.appId, app.ownerOpenId);
    await binding.registration.work;
    assert.equal(binding.registration.snapshot().status, 'completed');
    assert.equal((await binding.status()).privateChatPermissionMissing, undefined);
    assert.deepEqual(binding.applicationSnapshot(), app);
    assert.equal((await binding.requireBound()).openId, app.ownerOpenId);
    assert.ok(!cli.calls.some(c => c.args.includes('init') || c.args.includes('login')));
  } finally { binding.close(); await f.close(); }
});
