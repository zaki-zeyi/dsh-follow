import test from 'node:test';
import assert from 'node:assert/strict';
import { FeishuBinding } from '../server/feishu-binding.mjs';
import { applicationRunner, registrationRunner } from './fixtures/fake-feishu-application.mjs';
import { fixture } from './helpers.mjs';

test('私聊试用只为已绑定的指定应用申请单聊权限及接收消息事件', async () => {
  const f = fixture(), cli = applicationRunner();
  const app = { mode: 'custom', appId: 'cli_testreports', profile: 'research-test', ownerOpenId: 'ou_owner' };
  let wrongUrl = false;
  const sdk = registrationRunner({ customizeUrl(url) {
    url.pathname = '/page/launcher';
    url.searchParams.set('tp', 'sdk');
    url.searchParams.set('addons', 'encoded-test-addons');
    if (wrongUrl) url.searchParams.set('clientID', 'cli_otherapp');
  } });
  const binding = new FeishuBinding({ store: f.store, privateReportsAppId: app.appId, run: cli.run, registerApp: sdk.registerApp });
  cli.profiles.set(app.profile, { appId: app.appId, bound: true, openId: app.ownerOpenId });
  try {
    f.store.saveSetting('feishu-application', { ...app, appId: 'cli_otherapp' });
    assert.throws(() => binding.registration.start({ repairPrivateReports: true }), /只允许更新/);
    assert.equal(sdk.pending.length, 0);
    f.store.saveSetting('feishu-application', app);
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
    assert.deepEqual(binding.applicationSnapshot(), app);
    assert.equal((await binding.requireBound()).openId, app.ownerOpenId);
    assert.ok(!cli.calls.some(c => c.args.includes('init') || c.args.includes('login')));
  } finally { binding.close(); await f.close(); }
});
