import test from 'node:test';
import assert from 'node:assert/strict';
import { TopicDeletions } from '../server/topic-deletions.mjs';
import { FeishuOpenApiStorage } from '../server/feishu-openapi-storage.mjs';
import { topicCards, topicDeletionKey, topicDeletionResourceKey, topicDocumentKey, topicFolderKey, topicScope, topicTask } from '../server/topics.mjs';

const id = '11111111-1111-4111-8111-111111111111';
const root = { folderToken: 'Root', folderUrl: 'https://test.feishu.cn/drive/folder/Root' };
const app = { mode: 'custom', appId: 'cli_original', profile: 'original', ownerOpenId: 'ou_original' };
const scope = topicScope(root, app);
const key = topicDeletionKey(root, app, id);
const question = '删除测试专题';
const folder = (name, token) => ({ name, token, type: 'folder' });
const shortcut = (name, token, target_token) => ({ name, token, type: 'shortcut', shortcut_info: { target_type: 'folder', target_token } });
const doc = (name, token, type = 'docx') => ({ name, token, type, url: `https://test.feishu.cn/${type === 'doc' ? 'docs' : type}/${token}` });
const ok = data => Response.json({ code: 0, data });

function fixture({ flat = false } = {}) {
  const settings = new Map(), events = [], forgotten = [];
  const total = doc('总报', 'Total', flat ? 'doc' : 'docx');
  const task = { ...topicTask({ question, sources: ['官网'], topicId: id }, undefined, 1, flat ? { rootName: '专题调研库', flat: true } : {}),
    id: 'task-total', status: 'ready', createdAt: '2026-11-16T01:00:00Z', feishuRoot: root, feishuApp: app, publication: { status: 'published', url: total.url } };
  const store = {
    setting: name => structuredClone(settings.get(name) ?? null),
    saveSetting: (name, value) => settings.set(name, structuredClone(value)),
    deleteSetting: name => settings.delete(name),
    list: () => [task],
    transaction: fn => fn(),
    deleteDirectoryToken: token => forgotten.push(token),
    runtimeLog: name => events.push(['log', name]),
  };
  store.saveSetting(topicDocumentKey(task), { url: total.url });
  if (!flat) store.saveSetting(topicFolderKey(task), { folderToken: 'Topic', topicsFolderToken: 'Topics' });
  const files = flat ? {
    Root: [folder('专题调研库', 'Topics')], Topics: [total, doc('其他专题总报', 'OtherTotal')],
  } : {
    Root: [folder('专题追踪', 'Topics')], Topics: [folder(question, 'Topic'), folder('另一个专题', 'Other')],
    Topic: [total, folder('日报', 'Daily')], Daily: [doc('专题日报 · 2026-11-16', 'DailyReport')], Other: [],
  };
  const state = {
    selectedApp: app, selectedRoot: root, enabled: true, scopeReady: true, boundApp: app.appId, boundOwner: app.ownerOpenId,
    taskStatus: 'process', acceptDelete: () => ok({ task_id: 'DeleteJob' }), beforeList() {}, beforeStop() {},
  };
  const binding = {
    transport: 'openapi', applicationSnapshot: () => state.selectedApp,
    requireBound: async snapshot => {
      assert.deepEqual(snapshot, state.selectedApp);
      return { bound: true, appId: state.boundApp, openId: state.boundOwner, deletionReady: state.scopeReady };
    },
    json: async () => { events.push(['cli']); assert.fail('no CLI trash or poll'); },
  };
  const openApiStorage = new FeishuOpenApiStorage(async snapshot => {
    assert.deepEqual(snapshot, app, 'all Drive calls use the selected snapshot');
    return 'synthetic_grant';
  }, { fetch: async (input, options) => {
    assert.equal(options.headers.Authorization, 'Bearer synthetic_grant');
    const url = new URL(input);
    assert.equal(url.origin, 'https://open.feishu.cn');
    if (options.method === 'DELETE') {
      const token = url.pathname.split('/').at(-1), type = url.searchParams.get('type');
      assert.equal(url.searchParams.get('async'), 'true');
      events.push(['trash', token, type]);
      const persisted = store.setting(key);
      assert.equal(persisted.targets.find(t => t.token === token)?.trashState, 'attempted');
      assert.equal(persisted.scheduleStopped, true);
      assert.equal(state.enabled, false);
      return state.acceptDelete();
    }
    assert.equal(options.method, 'GET');
    if (url.pathname.endsWith('/task_check')) {
      events.push(['poll', url.searchParams.get('task_id')]);
      return ok({ status: state.taskStatus });
    }
    assert.equal(url.pathname, '/open-apis/drive/v1/files');
    const parent = url.searchParams.get('folder_token');
    events.push(['list', parent]);
    state.beforeList(parent);
    assert.ok(Object.hasOwn(files, parent), `unexpected parent: ${parent}`);
    return ok({ files: files[parent], has_more: state.incompleteParent === parent });
  } });
  const service = {
    binding, openApiStorage, store, feishuSettings: () => state.selectedRoot, cloudOnly: true, active: new Map(), queue: [],
    topicSchedules: {
      get: () => ({ enabled: state.enabled }),
      removeTopic: async (topicId, seenScope) => {
        assert.equal(topicId, id);
        assert.equal(seenScope, scope);
        assert.equal(store.setting(key).status, 'pending');
        if (state.enabled) {
          events.push(['stop']);
          state.beforeStop();
          state.enabled = false;
        }
      },
    },
  };
  const recreate = () => new TopicDeletions(service, { publicationRun: async () => { events.push(['cli']); assert.fail('no CLI listing'); } });
  let deletion = recreate();
  const preview = () => deletion.preview(id, scope);
  const remove = plan => deletion.remove(id, { scope, confirmation: plan.confirmation, confirmed: true });
  const seedOld = (target, scheduleStopped = true) => {
    const plan = { topicId: id, scope, question, status: 'pending', confirmation: 'a'.repeat(64), targets: [target], scheduleStopped };
    state.enabled = !scheduleStopped;
    store.saveSetting(key, plan);
    store.saveSetting(topicDeletionResourceKey(scope, target.type === 'folder' ? target.token : target.url), key);
    return plan;
  };
  const effects = () => events.filter(([kind]) => kind !== 'list' && kind !== 'log');
  return { state, store, task, service, total, files, events, forgotten, preview, remove, effects, seedOld, restart: () => { deletion = recreate(); } };
}

test('OpenAPI Topic stops the schedule first, resumes the saved task and waits for actual folder absence', async () => {
  const f = fixture();
  const plan = await f.preview();
  assert.equal(plan.totalCount, 1);
  assert.equal(plan.dailyCount, 1);
  assert.deepEqual(plan.targets.map(t => [t.rootToken, t.parent, t.token, t.trashProtocol, t.trashState]), [['Root', 'Topics', 'Topic', 'openapi-v1', 'ready']]);
  assert.deepEqual(f.effects(), []);
  assert.equal((await f.remove(plan)).status, 'pending');
  assert.equal(f.store.setting(key).targets[0].taskId, 'DeleteJob');
  assert.equal(topicCards(f.service, [])[0].deletion.status, 'pending');
  assert.equal(f.store.setting(topicDeletionResourceKey(scope, 'Topic')), key);
  f.files.Topic = [doc('重复总报', 'First'), doc('重复总报', 'Second')]; // Card projection would now fail.
  f.restart();
  assert.equal((await f.preview()).confirmation, plan.confirmation);
  assert.equal((await f.remove(plan)).status, 'pending'); // Async task still in process.
  f.state.taskStatus = 'success';
  assert.equal((await f.remove(plan)).status, 'pending'); // Task success is not directory absence.
  assert.equal(f.store.setting(key).targets[0].done, false);
  const replacement = folder(question, 'NewTopic');
  f.files.Topics.splice(0, 1, replacement);
  assert.equal((await f.remove(plan)).status, 'deleted');
  assert.deepEqual(f.effects(), [['stop'], ['trash', 'Topic', 'folder'], ['poll', 'DeleteJob'], ['poll', 'DeleteJob']]);
  assert.deepEqual(f.files.Topics, [replacement, folder('另一个专题', 'Other')]);
  assert.deepEqual(f.forgotten, ['Topic']);
  assert.deepEqual(f.store.list(), [f.task]);
  assert.deepEqual(f.store.setting(topicDocumentKey(f.task)), { url: f.total.url });
  assert.equal(f.store.setting(topicFolderKey(f.task)).folderToken, 'Topic');
  assert.equal(f.store.setting(topicDeletionResourceKey(scope, 'Topic')), key);
});

test('OpenAPI Topic flat legacy doc pins its actual parent and checks token even when listing has no URL', async () => {
  const f = fixture({ flat: true });
  const plan = await f.preview();
  assert.deepEqual(plan.targets.map(t => [t.type, t.token, t.parent]), [['doc', 'Total', 'Topics']]);
  f.state.acceptDelete = () => {
    f.files.Topics[0] = { ...f.total, url: undefined };
    throw new Error('synthetic timeout without task ID');
  };
  assert.equal((await f.remove(plan)).status, 'pending');
  f.restart();
  assert.equal((await f.remove(plan)).status, 'pending');
  assert.equal(f.store.setting(key).targets[0].trashState, 'attempted');
  assert.equal(f.store.setting(topicDeletionResourceKey(scope, f.total.url)), key);
  f.files.Topics.shift();
  f.state.incompleteParent = 'Topics';
  await assert.rejects(f.remove(plan), error => error.code === 'FEISHU_DRIVE_LIST_INCOMPLETE');
  assert.equal(f.store.setting(key).status, 'pending');
  f.state.incompleteParent = undefined;
  const unresolved = await f.remove(plan);
  assert.equal(unresolved.status, 'pending');
  assert.match(unresolved.message, /未证实已移入回收站/);
  assert.deepEqual(f.effects(), [['stop'], ['trash', 'Total', 'doc']]);
  assert.deepEqual(f.files.Topics.map(t => t.token), ['OtherTotal']);
  assert.deepEqual(f.files.Root.map(t => t.token), ['Topics']);
});

test('OpenAPI Topic does not list through a shortcut or dispatch after a parent is replaced', async () => {
  const f = fixture();
  f.files.Root = [shortcut('专题追踪', 'Shortcut', 'Topics')];
  await assert.rejects(f.preview(), error => error.status === 409);
  assert.deepEqual(f.events, [['list', 'Root']]);
  f.files.Root = [folder('专题追踪', 'Topics')];
  const plan = await f.preview();
  f.state.beforeStop = () => { f.files.Root = [shortcut('专题追踪', 'Shortcut', 'Topics'), folder('专题追踪', 'Replacement')]; };
  await assert.rejects(f.remove(plan), error => error.status === 409);
  assert.deepEqual(f.effects(), [['stop']]);
  assert.equal(f.store.setting(key).status, 'pending');
  assert.equal(f.store.setting(key).targets[0].trashState, 'ready');
  assert.equal(f.store.setting(topicDeletionResourceKey(scope, 'Topic')), key);
});

test('OpenAPI Topic removes only fresh intent and anchors when schedule stop fails', async () => {
  const f = fixture();
  const plan = await f.preview();
  f.state.beforeStop = () => {
    assert.equal(f.store.setting(topicDeletionResourceKey(scope, 'Topic')), key);
    throw new Error('synthetic schedule failure');
  };
  await assert.rejects(f.remove(plan), /synthetic schedule failure/);
  assert.deepEqual(f.effects(), [['stop']]);
  assert.equal(f.state.enabled, true);
  assert.equal(f.store.setting(key), null);
  assert.equal(f.store.setting(topicDeletionResourceKey(scope, 'Topic')), null);
  assert.deepEqual(f.store.setting(topicDocumentKey(f.task)), { url: f.total.url });
});

test('OpenAPI Topic declines a target that is repurposed as the shared digest archive before dispatch', async () => {
  const f = fixture();
  const plan = await f.preview();
  f.state.beforeStop = () => {
    f.files.Topics[0].name = '汇总日报';
    f.files.Topic = [doc('汇总日报 · 2026-11-16', 'SharedDigest')];
  };
  await assert.rejects(f.remove(plan), error => error.status === 409);
  assert.deepEqual(f.effects(), [['stop']]);
  assert.equal(f.store.setting(key).status, 'pending');
  assert.equal(f.files.Topic[0].token, 'SharedDigest');
});

test('OpenAPI Topic leaves old plans lacking their original parent or verified intent non-destructive', async () => {
  const flat = fixture({ flat: true });
  const malformed = flat.seedOld({ type: 'doc', token: 'Total', url: flat.total.url }, false);
  await assert.rejects(flat.remove(malformed), error => error.status === 409);
  assert.deepEqual(flat.events, []);
  assert.equal(flat.state.enabled, true);
  assert.deepEqual(flat.store.setting(key), malformed);
  assert.equal(flat.store.setting(topicDeletionResourceKey(scope, flat.total.url)), key);

  const nested = fixture();
  const oldPlan = nested.seedOld({ type: 'folder', token: 'Topic', parent: 'Topics' });
  assert.equal((await nested.remove(oldPlan)).status, 'pending');
  nested.files.Root = []; // Cannot infer target absence from a missing parent.
  await assert.rejects(nested.remove(oldPlan), error => error.status === 409);
  assert.deepEqual(nested.effects(), []);
  assert.equal(nested.store.setting(key).targets[0].trashProtocol, undefined);
});

test('OpenAPI Topic may only poll an old task ID and can resume that verification after restart', async () => {
  const f = fixture();
  const old = f.seedOld({ type: 'folder', token: 'Topic', parent: 'Topics', taskId: 'PriorCliJob' });
  f.state.taskStatus = 'success';
  assert.equal((await f.remove(old)).status, 'pending');
  f.files.Topics.shift();
  f.restart();
  assert.equal((await f.remove(old)).status, 'deleted');
  assert.deepEqual(f.effects(), [['poll', 'PriorCliJob']]);
});

test('OpenAPI Topic rechecks the selected owner, app and root around reads and makes no CLI fallback', async t => {
  for (const [what, change] of [
    ['owner', state => { state.selectedApp = { ...app, ownerOpenId: 'ou_other' }; }],
    ['app', state => { state.selectedApp = { ...app, appId: 'cli_other' }; }],
    ['root', state => { state.selectedRoot = { ...root, folderToken: 'OtherRoot' }; }],
  ]) await t.test(what, async () => {
    const f = fixture();
    const plan = await f.preview();
    f.state.beforeStop = () => { f.state.beforeList = () => change(f.state); };
    await assert.rejects(f.remove(plan), error => error.status === 409);
    assert.deepEqual(f.effects(), [['stop']]);
    assert.equal(f.store.setting(key).status, 'pending');
  });
  await t.test('missing grant, wrong grant and missing storage', async () => {
    const f = fixture();
    f.state.scopeReady = false;
    await assert.rejects(f.preview(), error => error.status === 428 && error.code === 'FEISHU_DELETE_SCOPE_REQUIRED');
    f.state.scopeReady = true;
    f.state.boundOwner = 'ou_wrong';
    await assert.rejects(f.preview(), error => error.status === 428);
    f.state.boundOwner = app.ownerOpenId;
    f.service.openApiStorage = undefined;
    await assert.rejects(f.preview(), error => error.status === 503);
    assert.deepEqual(f.events, []);
    assert.equal(f.state.enabled, true);
  });
  await t.test('pending OpenAPI target must not downgrade to CLI', async () => {
    const f = fixture();
    const plan = await f.preview();
    const pending = f.seedOld(plan.targets[0], false);
    f.service.openApiStorage = undefined;
    f.service.binding.transport = undefined;
    f.events.length = 0;
    await assert.rejects(f.remove(pending), error => error.status === 428);
    assert.deepEqual(f.events, []);
    assert.equal(f.state.enabled, true);
  });
});
