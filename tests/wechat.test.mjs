import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { createWeChatApi } from '../server/wechat-ilink.mjs';
import { WeChatBinding } from '../server/wechat-binding.mjs';
import { WeChatNotifications } from '../server/wechat-notifications.mjs';
import { Store } from '../server/store.mjs';

const publication = { target: 'feishu', status: 'published', url: 'https://fixture.feishu.cn/docx/ReportA?tracking=private#section' };
const initial = { qrcode: 'temporary-ticket', qrcode_img_content: 'https://liteapp.weixin.qq.com/q/fixture' };
const confirmed = { status: 'confirmed', ilink_bot_id: 'test-bot', ilink_user_id: 'test-owner', bot_token: 'test-secret', baseurl: 'https://ilinkai.weixin.qq.com/' };
async function until(check) {
  for (let tries = 0; tries < 100; tries++) {
    if (check()) return;
    await pause(20);
  }
  assert.fail('Timed out waiting for WeChat state');
}
function fixture(t) {
  const path = mkdtempSync(join(tmpdir(), 'follow-wechat-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test('iLink transport uses trusted HTTPS and sends only a plain owner message', async () => {
  const calls = [];
  const api = createWeChatApi(async (url, options) => {
    calls.push({ url, options });
    return Response.json(url.pathname.endsWith('qrcode_status') ? confirmed : url.pathname.endsWith('get_bot_qrcode') ? initial : {});
  });
  await api.begin();
  assert.equal(calls[0].url.pathname, '/ilink/bot/get_bot_qrcode');
  assert.equal(calls[0].url.searchParams.get('bot_type'), '3');
  assert.equal(calls[0].options.headers.Authorization, undefined);
  await api.login({ base: confirmed.baseurl, ticket: 'A & B', code: '123456' });
  assert.equal(calls[1].url.searchParams.get('qrcode'), 'A & B');
  assert.equal(calls[1].url.searchParams.get('verify_code'), '123456');
  const account = { base: confirmed.baseurl, token: 'test-secret', owner: 'test-owner', context: 'test-context' };
  await api.send(account, 'Example title\nhttps://fixture.feishu.cn/docx/ReportA');
  const { options } = calls[2];
  assert.equal(options.headers.Authorization, 'Bearer test-secret');
  assert.equal(options.redirect, 'error');
  const { msg } = JSON.parse(options.body);
  assert.equal(msg.to_user_id, 'test-owner');
  assert.equal(msg.context_token, 'test-context');
  assert.deepEqual(msg.item_list, [{ type: 1, text_item: { text: 'Example title\nhttps://fixture.feishu.cn/docx/ReportA' } }]);
  await assert.rejects(api.send({ ...account, base: 'https://ilinkai.weixin.qq.com.evil.test/' }, 'title'), /Untrusted/);
  assert.equal(calls.length, 3);
});

test('QR verification activates only after a private message from the scan owner; restores and unbinds', async t => {
  const path = fixture(t), sends = [];
  let ownerMessage = false;
  const api = {
    begin: async () => initial,
    login: async ({ code }) => code === '123456' ? confirmed : { status: 'need_verifycode' },
    connect: async () => ({}),
    updates: async () => ({ get_updates_buf: 'cursor', msgs: [
      { message_type: 1, from_user_id: 'other-user', context_token: 'wrong' },
      { message_type: 1, from_user_id: 'test-owner', group_id: 'group', context_token: 'group-token' },
      ...(ownerMessage ? [{ message_type: 1, from_user_id: 'test-owner', context_token: 'owner-context', item_list: [{ text: 'do not store me' }] }] : []),
    ] }),
    send: async (account, text) => sends.push([account.owner, account.context, text]),
  };
  const binding = new WeChatBinding(path, { api });
  try {
    const { flow } = await binding.begin();
    assert.match(flow.qr, /^data:image\/png;base64,/);
    assert.doesNotMatch(JSON.stringify(flow), /temporary-ticket/);
    await until(() => binding.status().flow?.state === 'verification');
    assert.throws(() => binding.verify('wrong-flow', '123456'), /失效/);
    binding.verify(flow.id, '123456');
    await until(() => binding.status().state === 'waiting_message');
    assert.equal(await binding.send(binding.generation, 'not active'), false);
    await assert.rejects(binding.begin(), /先停用/);
    ownerMessage = true;
    await until(() => binding.status().state === 'ready');
    assert.equal(await binding.send(binding.generation, 'report link'), true);
    assert.deepEqual(sends, [['test-owner', 'owner-context', 'report link']]);
    const config = join(path, 'wechat-binding.json');
    assert.doesNotMatch(readFileSync(config, 'utf8'), /do not store me|other-user|group-token/);
    assert.doesNotMatch(JSON.stringify(binding.status()), /test-owner|test-secret|owner-context/);
    if (process.platform !== 'win32') assert.equal(statSync(config).mode & 0o777, 0o600);
  } finally { await binding.close(); }
  const restarted = new WeChatBinding(path, { api });
  try {
    assert.equal(restarted.generation, binding.generation);
    await until(() => restarted.status().state === 'ready');
    restarted.unbind();
    assert.deepEqual(restarted.status(), { state: 'unbound' });
    assert.equal(await restarted.send(binding.generation, 'wrong account'), false);
    assert.throws(() => readFileSync(join(path, 'wechat-binding.json')), { code: 'ENOENT' });
  } finally { await restarted.close(); }
});

test('cancelling QR prevents an in-flight confirmation from binding later', async t => {
  let complete;
  const binding = new WeChatBinding(fixture(t), { api: {
    begin: async () => initial,
    login: () => new Promise(resolve => { complete = resolve; }),
  } });
  try {
    const { flow } = await binding.begin();
    assert.deepEqual(binding.cancel(flow.id), { state: 'unbound' });
    complete(confirmed);
    await pause(0);
    assert.equal(binding.generation, undefined);
  } finally { await binding.close(); }
});

test('new published documents send only title and canonical link, reject rebinding and never repeat an uncertain attempt', async t => {
  const path = fixture(t);
  const store = new Store(join(path, 'store.sqlite'));
  const app = { mode: 'default', profile: 'profile', ownerOpenId: 'owner' };
  const service = { store, binding: { applicationSnapshot: () => app } };
  const sent = [];
  const binding = { canSend: generation => generation === 'current', send: async (_, text) => { sent.push(text); return false; } };
  const notices = new WeChatNotifications(service, binding);
  const task = { id: 'task', publication, status: 'ready', direction: '日报\n标题', feishuApp: app, wechatGeneration: 'current', notification: { status: 'sent' } };
  try {
    await notices.report({ ...task, wechatGeneration: 'previous' });
    await notices.report({ ...task, status: 'failed' });
    await notices.report({ ...task, publication: { ...publication, status: 'publishing' } });
    await notices.report({ ...task, publication: { ...publication, url: 'https://fixture.feishu.cn.evil.test/docx/ReportA' } });
    await notices.report({ ...task, feishuApp: { ...app, ownerOpenId: 'previous' } });
    assert.deepEqual(sent, []);
    await Promise.all([notices.report(task), notices.report(task)]);
    const resumed = new WeChatNotifications(service, binding);
    await resumed.report(task);
    assert.deepEqual(sent, ['日报 标题\nhttps://fixture.feishu.cn/docx/ReportA']);
    assert.equal(task.notification.status, 'sent');
    await notices.report({ ...task, id: 'batch', industry: {}, publication: { ...publication, companies: [
      { name: '甲公司', url: 'https://fixture.feishu.cn/docx/ReportA' },
      { name: '乙公司', url: 'https://fixture.feishu.cn/docx/ReportB' },
    ] } });
    await notices.send('current', 'digest:example', '汇总日报 · 2026-01-02', 'https://fixture.feishu.cn/docx/Digest');
    assert.deepEqual(sent.slice(1), [
      '甲公司\nhttps://fixture.feishu.cn/docx/ReportA', '乙公司\nhttps://fixture.feishu.cn/docx/ReportB',
      '汇总日报 · 2026-01-02\nhttps://fixture.feishu.cn/docx/Digest',
    ]);
  } finally { store.close(); }
});
