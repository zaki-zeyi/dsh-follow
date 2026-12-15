import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createApp } from '../server/app.mjs';
import { BriefingNotifications } from '../server/briefing-notifications.mjs';
import { fixture, until } from './helpers.mjs';

const app = { mode: 'custom', appId: 'cli_reports', profile: 'report-app', ownerOpenId: 'ou_owner' };
const root = { rootName: '资讯追踪平台', folderToken: 'TestRoot' };
function total(extra = {}) {
  return {
    id: randomUUID(), createdAt: '2026-12-12T00:00:00Z', status: 'ready', runs: [],
    topic: { question: '测试主题', topicId: randomUUID() },
    feishuApp: app, feishuRoot: root, notificationRecipient: app.ownerOpenId, notificationApp: app,
    publication: { status: 'published', url: 'https://example.feishu.cn/docx/TopicTotal' },
    ...extra,
  };
}
function connect(f) {
  const sent = [], state = { app, user: app.ownerOpenId, responding: true };
  f.service.binding = {
    applicationSnapshot: () => state.app,
    async json(args) {
      if (args[0] === 'auth') return { appId: state.app.appId, identities: {
        user: { openId: state.user, available: true, verified: true }, bot: { available: true, verified: true },
      } };
      sent.push({ to: args[5], text: args[7], key: args[9] });
      return { ok: state.responding };
    },
  };
  f.service.notifications = new BriefingNotifications(f.service);
  return { sent, state };
}

test('重启恢复已提交的初始总报通知，沿用幂等键并跳过历史报告', async () => {
  const f = fixture(), { sent } = connect(f);
  try {
    const pending = total({ notification: { status: 'pending' } });
    const sending = total({ notification: { status: 'sending' } });
    const history = total();
    for (const task of [pending, sending, history]) f.store.save(task);
    f.service.recover();
    await until(() => [pending, sending].every(task => f.store.get(task.id).notification?.status === 'sent'));
    f.service.recover();
    await f.service.notifications.close();
    assert.deepEqual(sent.map(item => item.key).sort(), [pending.id, sending.id].sort());
    for (const item of sent) {
      assert.equal(item.to, app.ownerOpenId);
      assert.equal(item.text, `主题初始总报 · 测试主题已完成\n${pending.publication.url}`);
    }
    assert.equal(f.store.get(history.id).notification, undefined);
  } finally { await f.close(); }
});

test('初始总报通知可单独重试，但不能切换接收人或重新生成报告', async () => {
  const f = fixture(), { sent, state } = connect(f);
  const server = createApp(f.service).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const task = total();
    f.store.save(task);
    state.responding = false;
    await f.service.notifyReportCompletion(task);
    assert.equal(f.store.get(task.id).notification.status, 'failed');
    state.responding = true;
    state.user = 'ou_other';
    const retry = () => fetch(`http://127.0.0.1:${server.address().port}/api/topics/${task.id}/notify`, { method: 'POST' });
    assert.equal((await retry()).status, 200);
    assert.equal(sent.length, 1);
    assert.equal(f.store.get(task.id).notification.diagnostic.code, 'BINDING_CHANGED');
    state.user = app.ownerOpenId;
    assert.equal((await retry()).status, 200);
    assert.equal((await retry()).status, 409);
    assert.equal(f.store.get(task.id).notification.status, 'sent');
    assert.equal(f.store.get(task.id).status, 'ready');
    assert.deepEqual(f.store.get(task.id).publication, task.publication);
    assert.deepEqual(sent[1], sent[0]);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await f.close();
  }
});
