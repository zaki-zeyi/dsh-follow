import assert from 'node:assert/strict';
import test from 'node:test';
import { TopicSchedules } from '../server/topic-schedules.mjs';
import { topicDeletionKey, topicScope } from '../server/topics.mjs';

const now = Date.parse('2026-12-13T04:00:00Z');
const original = { mode: 'default' };
const current = { mode: 'custom', profile: 'confirmed', appId: 'cli_Original', ownerOpenId: 'ou_original' };
const root = { rootName: '原目录', folderToken: 'Root' };
const oldScope = topicScope(root, original);
const scope = topicScope(root, current);
const id = suffix => 'bb000000-0000-4000-8000-' + String(suffix).padStart(12, '0');

function fixture() {
  const tasks = [], plans = {}, settings = new Map(), submitted = [], removed = [], requests = new Map();
  const folders = {
    Root: [{ type: 'folder', name: '主题追踪', token: 'Topics' }],
    Topics: [],
  };
  let selected = current;
  const store = {
    list: () => tasks,
    setting: key => structuredClone(key === 'topic-schedules' && !settings.has(key) ? plans : settings.get(key)),
    saveSetting: (key, value) => settings.set(key, structuredClone(value)),
    request: key => requests.get(key),
    runtimeLog() {},
  };
  const service = {
    store, cloudOnly: true, nativeSessions: {}, feishuSettings: () => root,
    binding: {
      applicationSnapshot: () => selected,
      async requireBound(application, options) {
        assert.equal(application, selected);
        assert.equal(options.allowDeferred,false);
        return { appId: selected.appId, openId: selected.ownerOpenId };
      },
    },
    require: taskId => submitted.find(task => task.id === taskId),
    async createAuthorized(input, key, metadata) {
      const task = { id: id(99 + submitted.length), ...input, ...metadata };
      requests.set(key, { task_id: task.id });
      submitted.push(task);
      return task;
    },
  };
  const host = {
    schedule: {
      async edit(request, sessionId) { removed.push({ request, sessionId }); },
      async create() { assert.fail('Migration must reuse the original automation'); },
    },
  };
  let duringList;
  const schedules = new TopicSchedules(service, host, { publicationRun: async (_cmd, args) => {
    duringList?.();
    const token = args[args.indexOf('--folder-token') + 1];
    return { stdout: JSON.stringify({ ok: true, data: { files: folders[token] ?? [] } }) };
  } });
  service.topicSchedules = schedules;
  function add(index, { otherUser = false, redirected = false, deleted = false, currentEnabled, wrongFolder = false } = {}) {
    const oldTopicId = id(index), newTopicId = id(index + 30);
    const reference = { name: '主题 ' + index, token: 'Folder' + index, type: 'folder' };
    const url = 'https://example.feishu.cn/docx/Report' + index;
    const oldUrl = wrongFolder ? 'https://example.feishu.cn/docx/Unrelated' : url;
    const previous = {
      id: id(index + 60), topic: { topicId: oldTopicId, question: reference.name, workflowVersion: 468 },
      feishuRoot: root, feishuApp: original, createdAt: '2026-12-01T02:00:00Z',
      status: 'ready', publication: { status: 'published', url: oldUrl, topicFolderToken: wrongFolder ? 'Unrelated' : reference.token },
      scheduled: { kind: 'topic' },
    };
    previous.notification = { status: 'sent', appId: current.appId,
      recipient: otherUser ? 'ou_different' : current.ownerOpenId, idempotencyKey: redirected ? id(800) : previous.id };
    tasks.push(previous, {
      ...previous, id: id(index + 90), feishuApp: current, topic: { ...previous.topic, topicId: newTopicId },
      publication: { ...previous.publication, url, topicFolderToken: reference.token },
    });
    folders.Topics.push(reference);
    folders[reference.token] = [{ type: 'docx', name: reference.name + '总报', url }];
    const plan = {
      scope: oldScope, topicId: oldTopicId, enabled: true, time: '10:00', lookbackDays: 2, sessionId: id(index + 100),
      record: { id: 'legacy-' + index }, activatedAt: '2026-12-01T00:00:00Z',
      research: { question: reference.name, sources: ['全网'], requirements: '保留原调研要求' },
    };
    plans[oldScope + ':' + oldTopicId] = plan;
    if (deleted) settings.set(topicDeletionKey(root, original, oldTopicId), { status: 'deleted' });
    if (currentEnabled !== undefined) plans[scope + ':' + newTopicId] = {
      ...plan, scope, topicId: newTopicId, enabled: currentEnabled, time: '10:01', activatedAt: new Date(now).toISOString(),
      record: currentEnabled ? { id: 'current-' + index } : undefined,
    };
    return { oldTopicId, newTopicId, plan };
  }
  return { add, removed, schedules, store, submitted,
    setApplication: application => { selected = application; },
    onList: callback => { duringList = callback; },
  };
}

test('同一应用和账号重新绑定后复用定时任务，保留新设置、补齐当天日报并拒绝过期回调', async t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const { add, removed, schedules, store, submitted } = fixture();
  const recoverable = add(1), manual = add(2, { currentEnabled: true }), disabled = add(3, { currentEnabled: false });
  const excluded = [
    add(4, { otherUser: true }), add(5, { redirected: true }),
    add(6, { deleted: true }), add(7, { wrongFolder: true }),
  ];
  await schedules.reconcileBindings();
  const saved = store.setting('topic-schedules');
  const migrated = saved[scope + ':' + recoverable.newTopicId];
  assert.equal(migrated.record.id, recoverable.plan.record.id);
  assert.equal(migrated.sessionId, recoverable.plan.sessionId);
  assert.deepEqual(migrated.research, recoverable.plan.research);
  assert.equal(migrated.lookbackDays, 2);
  assert.equal(migrated.activatedAt, new Date(now).toISOString());
  assert.equal(saved[oldScope + ':' + recoverable.oldTopicId].enabled, false);
  assert.equal(saved[scope + ':' + manual.newTopicId].time, '10:01');
  assert.equal(saved[scope + ':' + manual.newTopicId].record.id, 'current-2');
  assert.equal(saved[scope + ':' + disabled.newTopicId].enabled, false);
  assert.deepEqual(removed.map(entry => entry.request.id), ['legacy-2', 'legacy-3']);
  for (const topic of excluded) {
    assert.equal(saved[scope + ':' + topic.newTopicId], undefined);
    assert.equal(saved[oldScope + ':' + topic.oldTopicId].enabled, true);
  }
  await schedules.catchUpMissed(now);
  await assert.rejects(schedules.trigger(recoverable.oldTopicId, { scope: oldScope }), /早于日报计划恢复时间/);
  await assert.rejects(schedules.trigger(recoverable.newTopicId, { scope, scheduledFor: '2026-12-13T02:00:00Z' }), /早于日报计划恢复时间/);
  await assert.rejects(schedules.trigger(disabled.oldTopicId, { scope: oldScope }), /账号或目录已切换/);
  await schedules.catchUpMissed(now);
  assert.deepEqual(submitted.map(task => task.topic.topicId).sort(), [recoverable.newTopicId, manual.newTopicId]);
  assert.ok(submitted.every(task => task.scheduled.scheduledFor.startsWith('2026-12-13T02:0')));

  t.mock.timers.setTime(Date.parse('2026-12-14T02:04:00Z'));
  const task = await schedules.trigger(recoverable.oldTopicId, { scope: oldScope });
  assert.equal(task.topic.topicId, recoverable.newTopicId);
  assert.equal(task.scheduled.scheduledFor, '2026-12-14T02:00:00.000Z');
  assert.equal(await schedules.trigger(recoverable.newTopicId, { scope }), task);
  await schedules.reconcileBindings();
  assert.equal(submitted.length, 3);
  assert.equal(removed.length, 2);
});

test('飞书目录同步期间切换账号时保留所有旧计划', async () => {
  const { add, schedules, onList, setApplication, removed, store } = fixture();
  const { oldTopicId, newTopicId } = add(1);
  onList(() => setApplication({ ...current, ownerOpenId: 'ou_new' }));
  await assert.rejects(schedules.reconcileBindings(), /同步期间专题目录或账号已变化/);
  assert.equal(store.setting('topic-schedules')[oldScope + ':' + oldTopicId].enabled, true);
  assert.equal(store.setting('topic-schedules')[scope + ':' + newTopicId], undefined);
  assert.deepEqual(removed, []);
});

test('同一账号切回曾用绑定时再次接回计划', async t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const { add, removed, schedules, setApplication, store, submitted } = fixture();
  const { oldTopicId, newTopicId, plan } = add(1);
  await schedules.reconcileBindings();

  const next = { ...current, profile: 'confirmed-again' };
  const nextScope = topicScope(root, next);
  setApplication(next);
  await schedules.reconcileBindings();
  let saved = store.setting('topic-schedules');
  assert.equal(saved[scope + ':' + newTopicId].enabled, false);
  assert.equal(Object.values(saved).find(item => item.scope === nextScope)?.record.id, plan.record.id);

  setApplication(current);
  await schedules.reconcileBindings();
  saved = store.setting('topic-schedules');
  assert.equal(saved[scope + ':' + newTopicId].enabled, true);
  assert.equal(saved[scope + ':' + newTopicId].record.id, plan.record.id);
  assert.deepEqual(removed, []);
  t.mock.timers.setTime(Date.parse('2026-12-14T02:04:00Z'));
  const task = await schedules.trigger(oldTopicId, { scope: oldScope });
  assert.equal(task.topic.topicId, newTopicId);
  assert.equal(submitted.length, 1);
});
