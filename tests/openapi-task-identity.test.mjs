import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BriefingSchedules, reportWindow } from '../server/briefings.mjs';
import { createApp } from '../server/app.mjs';
import { BriefingNotifications } from '../server/briefing-notifications.mjs';
import { ServiceError } from '../server/service-error.mjs';
import { folderCacheKey } from '../server/feishu-folder.mjs';
import { fixture, until } from './helpers.mjs';

const original = { mode: 'custom', profile: 'test-profile', appId: 'cli_fixture', ownerOpenId: 'ou_fixture' };
const differentActor = { ...original, ownerOpenId: 'ou_other' };
const differentApp = { ...original, appId: 'cli_other' };
const verified = { appId: original.appId, openId: original.ownerOpenId };
const unknown = { mode: 'default' };
const when = new Date('2026-11-06T02:30:00Z'); // Friday 10:30, Asia/Shanghai.
const research = { companies: ['后摩智能'], dimensions: ['融资'], sources: ['公司官网'], requirements: '' };
const plan = kind => ({ kind, time: '10:30', weekday: 5, enabled: true, research });
const input = { direction: '核对测试数据', sources: 'web' };
const folder = token => ({ rootName: '固定根目录', folderUrl: `https://example.feishu.cn/drive/folder/${token}` });

function setup(t, { cloudOnly = true, transport = 'openapi' } = {}) {
  let selected = original, grant, beforeDispatch;
  const runs = [], notices = [], auth = [], writes = [], records = new Map();
  let nextRecord = 0, sessions = 0;
  const f = fixture({
    researcher: { transport: 'dsh-native', async run(task, { beforePrompt }) {
      await beforeDispatch?.();
      await beforePrompt?.();
      runs.push(structuredClone(task));
      if (!task.cloudOnly) throw new Error('fixture stopped after verifying dispatch');
      return { cloudDelivery: { status: 'published', folderToken: task.feishuRoot.folderToken ?? 'ResolvedRoot',
        reportFolderToken: 'BriefingFolder', url: 'https://example.feishu.cn/docx/FixtureReport', noUpdates: true } };
    } },
    publisher: { kind: 'local', async publish(task) { writes.push(task.id); return { status: 'published', target: 'local' }; } },
  });
  t.after(() => f.close());
  const { service } = f;
  service.cloudOnly = cloudOnly;
  service.binding = {
    transport,
    applicationSnapshot: () => selected,
    async requireBound(application = selected) {
      auth.push(structuredClone(application));
      if (grant) return grant(application);
      return { appId: selected.appId, openId: selected.ownerOpenId };
    },
    async verifyNotificationRecipient(application, recipient) {
      assert.equal(application.appId, original.appId);
      assert.equal(recipient, original.ownerOpenId);
      await service.requireOpenApiActor(application);
    },
    async sendBotNotification(application, recipient, text) {
      notices.push({ application, recipient, text });
      return { messageId: 'om_fixture' };
    },
  };
  service.notifications = new BriefingNotifications(service);
  service.nativeSessions = {
    workRoot: f.dir, async createHostSession() { return { sessionId: `test-${++sessions}` }; }, async bindSession() {},
  };
  const host = {
    schedule: {
      async create(sessionId, spec) { const record = { id: `record-${++nextRecord}`, sessionId, ...spec }; records.set(record.id, record); return record; },
      async delete({ id }) { records.delete(id); return { deleted: true }; },
    },
    sessionController: { async resolveAgent(session) { return { agent: { session } }; } },
    permissionPresets: { set() {} },
  };
  const schedules = new BriefingSchedules(service, host, 'http://localhost');
  return { ...f, host, schedules, records, runs, notices, auth, writes, select: actor => { selected = actor; },
    grant: fn => { grant = fn; }, onDispatch: fn => { beforeDispatch = fn; }, sessions: () => sessions };
}

test('daily and weekly pin verified actor and root, retain unavailable occurrences and cards, and never redirect notification', async t => {
  const f = setup(t);
  f.service.setFeishuSettings(folder('OriginalRoot'));
  await f.schedules.save({ daily: '10:30', weekly: '10:30', weekday: 5, enabled: true, research });
  const saved = f.store.setting('briefing-schedule');
  for (const kind of ['daily', 'weekly']) {
    const pin = saved.plans[kind].feishu;
    assert.deepEqual(pin.application, original);
    assert.equal(pin.root.folderToken, 'OriginalRoot');
    assert.equal(Object.hasOwn(f.schedules.get(kind), 'feishu'), false);
  }
  f.service.setFeishuSettings(folder('OtherRoot'));
  for (const actor of [differentActor, differentApp, unknown]) {
    f.select(actor);
    for (const kind of ['daily', 'weekly']) await assert.rejects(f.schedules.trigger(kind, { scheduledFor: when }), { status: 409 });
  }
  assert.equal(f.store.list().length, 0);
  assert.equal(f.sessions(), 1);
  assert.equal(f.auth.length, 2); // Mismatch is rejected before granting authority to the wrong actor.

  f.select(original);
  f.grant(async () => { throw new ServiceError(428, 'upstream grant detail'); });
  const failed = [];
  for (const kind of ['daily', 'weekly']) {
    const [a, b] = await Promise.all([f.schedules.trigger(kind, { scheduledFor: when }), f.schedules.trigger(kind, { scheduledFor: when })]);
    assert.equal(a.id, b.id);
    assert.equal(a.status, 'failed');
    assert.equal(a.stage, 'research');
    assert.equal(a.scheduledAuthorizationBlocked, true);
    assert.match(a.error, /恢复原应用和账号/);
    assert.doesNotMatch(a.error, /upstream/);
    assert.deepEqual(a.runs, []);
    assert.equal(a.scheduled.scheduledFor, when.toISOString());
    assert.deepEqual(a.briefing.window, reportWindow(kind, when));
    assert.equal(a.feishuRoot.folderToken, 'OriginalRoot');
    assert.equal(a.notificationRecipient, original.ownerOpenId);
    assert.deepEqual(a.notificationApp, original);
    assert.equal(f.schedules.get(kind).enabled, true);
    failed.push(a);
  }
  assert.deepEqual(f.store.setting('briefing-schedule'), saved);
  assert.equal(f.runs.length, 0);
  assert.equal(f.notices.length, 0);
  f.grant(undefined);
  f.select(differentActor);
  for (const task of failed) {
    assert.throws(() => f.service.retry(task.id, 'research'), { status: 409 });
    assert.deepEqual(f.service.require(task.id), task);
    await assert.rejects(f.schedules.trigger(task.briefing.kind, { scheduledFor: when }), { status: 409 });
  }
  f.select(original);
  for (const task of failed) {
    f.service.retry(task.id, 'research');
    const done = await until(() => { const latest = f.service.require(task.id); return latest.notification?.status === 'sent' && latest; });
    assert.equal(done.status, 'ready');
    assert.equal(done.feishuRoot.folderToken, 'OriginalRoot');
    assert.equal(done.runs.length, 1);
    assert.equal((await f.schedules.trigger(task.briefing.kind, { scheduledFor: when })).id, task.id);
  }
  assert.deepEqual(f.notices.map(notice => notice.recipient), [original.ownerOpenId, original.ownerOpenId]);
  f.select(differentActor);
  const retryable = f.service.require(failed[0].id);
  retryable.notification = { status: 'failed' };
  f.store.save(retryable);
  await f.service.notifications.send(retryable.id, { currentUser: true });
  assert.equal(f.service.require(retryable.id).notification.status, 'failed');
  assert.equal(f.notices.length, 2);
});

test('new plans pin the discovered root; editing time cannot adopt a different binding or root', async t => {
  const f = setup(t);
  let resolutions = 0;
  f.service.directories = { async findDefaultRoot(app) {
    assert.deepEqual(app, original);
    resolutions++;
    return { rootName: f.service.feishuSettings(app).rootName, folderToken: 'DiscoveredRoot' };
  } };
  await f.schedules.save(plan('daily'));
  const saved = f.store.setting('briefing-schedule');
  assert.equal(saved.plans.daily.feishu.root.folderToken, 'DiscoveredRoot');
  assert.equal(resolutions, 1);
  f.service.setFeishuSettings(folder('ChangedRoot'));
  f.select(differentActor);
  await assert.rejects(f.schedules.save({ ...plan('daily'), time: '11:31' }), { status: 409 });
  assert.deepEqual(f.store.setting('briefing-schedule'), saved);
  f.select(original);
  await f.schedules.save({ ...plan('daily'), time: '11:31' });
  assert.equal(f.schedules.get('daily').time, '11:31');
  assert.deepEqual(f.store.setting('briefing-schedule').plans.daily.feishu, saved.plans.daily.feishu);
  assert.equal(resolutions, 1);
});

test('old enabled CLI plans are not adopted or fired by OpenAPI trigger, edits, defaults, or catch-up', async t => {
  const f = setup(t, { transport: 'cli' });
  await f.schedules.save({ daily: '10:30', weekly: '10:30', weekday: 5, enabled: true, research });
  const legacy = f.store.setting('briefing-schedule');
  for (const entry of Object.values(legacy.plans)) entry.activatedAt = '2026-11-05T02:00:00Z';
  f.store.saveSetting('briefing-schedule', legacy);
  f.service.binding.transport = 'openapi';
  const authCount = f.auth.length;
  for (const kind of ['daily', 'weekly']) {
    await assert.rejects(f.schedules.trigger(kind, { scheduledFor: when }), { status: 409 });
    await assert.rejects(f.schedules.save(plan(kind)), { status: 409 });
    assert.equal(f.schedules.get(kind).enabled, true);
  }
  assert.deepEqual(await f.schedules.enableDefaults({ industry: research }), { daily: 'unchanged', weekly: 'unchanged' });
  assert.deepEqual(await f.schedules.catchUpMissed(when.valueOf() + 60000), []);
  const after = f.store.setting('briefing-schedule');
  assert.deepEqual(after.plans, legacy.plans);
  assert.deepEqual(after.records, legacy.records);
  assert.equal(after.catchUpErrors, undefined);
  assert.equal(f.auth.length, authCount);
  assert.equal(f.store.list().length, 0);
  await f.schedules.stop('daily');
  await f.schedules.save(plan('daily'));
  assert.deepEqual(f.store.setting('briefing-schedule').plans.daily.feishu.application, original);
});

test('ownership confirmation keeps the existing host schedule and history; only later slots are eligible', async t => {
  const f = setup(t, { transport: 'cli' });
  f.service.briefingSchedules = f.schedules;
  f.service.setFeishuSettings(folder('OriginalRoot'));
  await f.schedules.save({ daily: '10:30', weekly: '10:30', weekday: 5, enabled: true, research });
  const oldTime = new Date(Date.now() - 10 * 86400000);
  const oldTask = await f.schedules.trigger('daily', { scheduledFor: oldTime });
  const history = await until(() => { const task = f.service.require(oldTask.id); return task.status === 'ready' && task.notification?.status === 'sent' && task; });
  const savedBefore = f.store.setting('briefing-schedule');
  const hostRecords = structuredClone(f.records);
  f.service.binding.transport = 'openapi';

  const listener = createApp(f.service).listen(0, '127.0.0.1');
  await new Promise(resolve => listener.once('listening', resolve));
  t.after(() => { listener.closeAllConnections(); return new Promise(resolve => listener.close(resolve)); });
  const url = `http://127.0.0.1:${listener.address().port}/api/briefings/schedule`;
  const get = kind => fetch(`${url}?kind=${kind}`).then(res => res.json());
  const confirm = (kind, confirmation, confirmed = true) => fetch(url + '/ownership', { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind, confirmation, confirmed }) });
  const waiting = await get('daily');
  assert.equal(waiting.ownershipConfirmationRequired, true);
  assert.equal(waiting.nextRunAt, null);
  assert.equal(waiting.enabled, true);
  assert.deepEqual(await f.schedules.catchUpMissed(), []);
  const previewResponse = await fetch(url + '/ownership?kind=daily');
  assert.equal(previewResponse.headers.get('cache-control'), 'no-store');
  const { confirmation, ownerOpenId, appId, folderUrl } = await previewResponse.json();
  assert.deepEqual({ ownerOpenId, appId, folderUrl }, { ownerOpenId: original.ownerOpenId, appId: original.appId, folderUrl: folder('OriginalRoot').folderUrl });
  assert.equal((await confirm('daily', confirmation, false)).status, 400);
  assert.equal((await confirm('weekly', confirmation)).status, 409);
  assert.deepEqual(f.store.setting('briefing-schedule'), savedBefore);
  const done = await confirm('daily', confirmation);
  assert.equal(done.status, 200);
  const activated = await done.json();
  assert.equal(activated.ownershipConfirmationRequired, undefined);
  assert.ok(activated.ownershipConfirmedAt);
  assert.ok(Date.parse(activated.nextRunAt) > Date.parse(activated.ownershipConfirmedAt));
  assert.equal((await get('weekly')).ownershipConfirmationRequired, true);
  assert.equal((await confirm('daily', confirmation)).status, 409);
  assert.deepEqual(f.records, hostRecords);
  assert.deepEqual(f.service.require(oldTask.id), history);
  assert.deepEqual(await f.schedules.catchUpMissed(Date.parse(activated.ownershipConfirmedAt)), []);
  await assert.rejects(f.schedules.trigger('daily', { scheduledFor: Date.parse(activated.ownershipConfirmedAt) }), { status: 409 });
  await assert.rejects(f.schedules.trigger('daily', { scheduledFor: oldTime }), { status: 409 });
  assert.equal(f.store.list().length, 1);
  const next = await f.schedules.trigger('daily', { scheduledFor: Date.parse(activated.nextRunAt) + 1000 });
  assert.notEqual(next.id, oldTask.id);
  assert.deepEqual(next.feishuApp, original);
  assert.equal(next.feishuRoot.folderToken, 'OriginalRoot');
  assert.deepEqual(f.service.require(oldTask.id), history);
});

test('old ownership preview cannot authorize a later account, root or mismatched grant', async t => {
  const f = setup(t, { transport: 'cli' });
  f.service.setFeishuSettings(folder('OriginalRoot'));
  await f.schedules.save(plan('weekly'));
  f.service.binding.transport = 'openapi';
  const saved = f.store.setting('briefing-schedule');
  const preview = () => ({ kind: 'weekly', confirmed: true, confirmation: f.schedules.previewOwnership('weekly').confirmation });
  const action = preview();
  f.select(differentActor);
  await assert.rejects(f.schedules.confirmOwnership(action), { status: 409 });
  f.select(original);
  f.grant(async () => ({ ...verified, openId: differentActor.ownerOpenId }));
  await assert.rejects(f.schedules.confirmOwnership(action), { status: 409 });
  f.grant(async () => { f.service.setFeishuSettings(folder('OtherRoot')); return verified; });
  await assert.rejects(f.schedules.confirmOwnership(action), { status: 409 });
  assert.deepEqual(f.store.setting('briefing-schedule'), saved);
  assert.equal(f.store.list().length, 0);
  assert.equal(f.schedules.get('weekly').ownershipConfirmationRequired, true);
  f.grant(undefined);
  assert.equal((await f.schedules.confirmOwnership(preview())).ownershipConfirmationRequired, undefined);
  assert.equal(f.store.setting('briefing-schedule').plans.weekly.feishu.root.folderToken, 'OtherRoot');
});

test('check selected actor after authorization awaits and during host registration; no unverified schedule or occurrence', async t => {
  const f = setup(t);
  f.grant(async () => ({ ...verified, appId: differentApp.appId }));
  await assert.rejects(f.schedules.save(plan('daily')), { status: 409 });
  assert.equal(f.sessions(), 0);
  f.grant(undefined);
  const create = f.host.schedule.create;
  f.host.schedule.create = async (...args) => { const record = await create(...args); f.select(differentActor); return record; };
  await assert.rejects(f.schedules.save(plan('weekly')), { status: 409 });
  assert.equal(f.schedules.get('weekly').enabled, false);
  assert.equal(f.records.size, 0);
  f.host.schedule.create = create;
  f.select(original);
  await f.schedules.save(plan('weekly'));
  f.grant(async () => { f.select(differentApp); throw new ServiceError(428, 'different binding'); });
  await assert.rejects(f.schedules.trigger('weekly', { scheduledFor: when }), { status: 409 });
  assert.equal(f.store.list().length, 0);
  assert.equal(f.schedules.get('weekly').enabled, true);
  assert.equal(f.records.size, 1);
  f.select(original);
  f.grant(async () => ({ ...verified, openId: differentActor.ownerOpenId }));
  await assert.rejects(f.schedules.trigger('weekly', { scheduledFor: when }), { status: 409 });
  assert.equal(f.store.list().length, 0);
});

test('OpenAPI retry fails before any task mutation, queue admission or delegated retry for unknown or different original actors', async t => {
  const f = setup(t);
  f.service.enqueue = () => {};
  const created = await f.service.createAuthorized(input);
  f.service.enqueue = () => assert.fail('retry must not enqueue');
  f.service.topicDigest = { assertTask() { assert.fail('must not call digest'); }, prepareResearchRetry() { assert.fail('must not call digest'); }, close() {} };
  f.service.queuedSaves = { retry() { assert.fail('must not call queued saves'); }, close() {} };
  for (const { actor, app, prior, owner = original.ownerOpenId } of [
    { actor: differentActor, app: original }, { actor: differentApp, app: original },
    { actor: original, app: { mode: 'custom', appId: original.appId } },
    { actor: original, app: original, prior: { ownerOpenId: differentActor.ownerOpenId } },
    { actor: original, app: original, prior: differentApp },
    { actor: original, app: original, owner: differentActor.ownerOpenId },
  ]) {
    f.select(actor);
    f.store.save({ ...created, status: 'failed', queuedSave: { ownerOpenId: owner }, topicDigest: {}, feishuApp: app,
      runs: prior ? [{ feishuApp: prior }, { feishuApp: original }] : [] });
    const before = f.service.require(created.id), events = f.store.events(created.id);
    for (const stage of ['research', 'publish']) assert.throws(() => f.service.retry(created.id, stage), { status: 409 });
    assert.deepEqual(f.service.require(created.id), before);
    assert.deepEqual(f.store.events(created.id), events);
  }
});

test('OpenAPI execution rechecks selected and verified identities before run, cloud preparation or publication', async t => {
  const f = setup(t);
  f.service.enqueue = () => {};
  const task = await f.service.createAuthorized(input);
  f.service.prepareCloudRoot = () => assert.fail('must not claim a root');
  const previousRun = { id: 'previous', status: 'completed', feishuApp: original };
  for (const attempt of [
    { actor: differentActor, app: original },
    { actor: original, app: unknown },
    { actor: original, app: original, priorApp: differentActor },
    { actor: original, app: original, verify: async () => ({ ...verified, appId: differentApp.appId }) },
    { actor: original, app: original, verify: async () => ({ appId: original.appId }) },
    { actor: original, app: original, verify: async () => { f.select(differentActor); return verified; } },
  ]) {
    for (const stage of ['research', 'publish']) {
      f.select(attempt.actor); f.grant(attempt.verify);
      const runs = [{ ...previousRun, feishuApp: attempt.priorApp ?? original }];
      f.store.save({ ...task, feishuApp: attempt.app, runs });
      await f.service.execute(task.id, stage, new AbortController().signal);
      const latest = f.service.require(task.id);
      assert.deepEqual(latest.runs, runs);
      assert.equal(stage === 'research' ? latest.status : latest.publication.status, 'failed');
    }
  }
  assert.equal(f.runs.length, 0);
  assert.equal(f.writes.length, 0);
  assert.equal(f.store.setting(folderCacheKey(task.feishuRoot)), null);
});

test('binding changes after the execution admission still prevent native prompt dispatch', async t => {
  const f = setup(t);
  f.onDispatch(() => { f.select(differentActor); });
  const task = await f.service.createAuthorized(input);
  const failed = await until(() => { const latest = f.service.require(task.id); return latest.status === 'failed' && latest; });
  assert.equal(f.runs.length, 0);
  assert.match(failed.error, /账号.*不一致/);
});

test('an eligible retry cannot run if the binding changes before queue drain', async t => {
  const f = setup(t);
  const enqueue = f.service.enqueue;
  f.service.enqueue = () => {};
  const task = await f.service.createAuthorized(input);
  const previous = { id: 'legacy', status: 'failed' }; // Missing optional run snapshot is not contradictory evidence.
  f.store.save({ ...task, status: 'failed', runs: [previous] });
  f.service.enqueue = enqueue;
  assert.equal(f.service.retry(task.id, 'research').status, 'queued');
  f.select(differentActor);
  const failed = await until(() => { const latest = f.service.require(task.id); return latest.status === 'failed' && latest; });
  assert.deepEqual(failed.runs, [previous]);
  assert.equal(f.runs.length, 0);
  assert.deepEqual(failed.feishuApp, original);
});

test('OpenAPI ignores stale native CLI delivery receipts while accepting platform queue completion', async t => {
  const f = setup(t);
  f.service.enqueue = () => {};
  const created = await f.service.createAuthorized(input);
  const task = { ...created, terminalId: 'legacy-terminal', status: 'running', stage: 'saving' };
  f.store.save(task);
  f.store.saveTerminal({ id: task.terminalId, taskId: task.id, deliveryRequestId: 'legacy-receipt' });
  const receipt = { requestId: 'legacy-receipt', status: 'published', folderToken: 'OriginalRoot', url: 'https://example.feishu.cn/docx/Old' };
  const events = f.store.events(task.id);
  f.service.recordAgentDelivery(task.id, task.terminalId, receipt);
  assert.deepEqual(f.service.require(task.id), task);
  assert.deepEqual(f.store.events(task.id), events);
  f.service.completeQueuedSave(task, { ...receipt, requestId: 'queued-receipt', url: 'https://example.feishu.cn/docx/Queued' });
  assert.equal(f.service.require(task.id).publication.owner, 'platform');
  assert.equal(f.service.require(task.id).publication.url, 'https://example.feishu.cn/docx/Queued');
});

test('OpenAPI guard uses the task snapshot even for non-cloud task execution and publication', async t => {
  const f = setup(t, { cloudOnly: false });
  f.service.enqueue = () => {};
  const task = await f.service.createAuthorized(input);
  assert.deepEqual(task.feishuApp, original);
  f.select(differentActor);
  await f.service.execute(task.id, 'research', new AbortController().signal);
  await f.service.execute(task.id, 'publish', new AbortController().signal);
  assert.deepEqual(f.service.require(task.id).runs, []);
  assert.equal(f.runs.length, 0);
  assert.equal(f.writes.length, 0);
});
