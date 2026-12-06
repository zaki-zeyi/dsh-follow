import assert from 'node:assert/strict';
import test from 'node:test';
import { OPENAPI_TRASH_PROTOCOL, serializeTrash, trashTarget } from '../server/cloud-trash.mjs';
import { ServiceError } from '../server/service-error.mjs';

const app = { appId: 'verified-app' };
const identity = { type: 'docx', token: 'exact-doc', parent: 'exact-parent' };
const fresh = (fields = {}) => ({
  ...identity, done: false, trashProtocol: OPENAPI_TRASH_PROTOCOL, trashState: 'ready', ...fields,
});
const unexpected = () => { assert.fail('unexpected operation'); };
const save = () => {};
const allow = { verifyPresent: () => true };
const secret = 'raw-upstream-detail private-token';
const errorIs = status => error => {
  assert.ok(error instanceof ServiceError);
  assert.equal(error.status, status);
  assert.doesNotMatch(error.message, /private-token|raw-upstream-detail/);
  assert.equal(error.cause, undefined);
  assert.equal(error.recovery, undefined);
  return true;
};

function openApi(trash, trashStatus = unexpected) {
  return { binding: { transport: 'openapi', json: unexpected }, openApiStorage: { drive: { trash, trashStatus } } };
}

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

test('OpenAPI verifies the exact immutable identity and awaits durable intent before DELETE', async () => {
  const target = fresh({ url: 'https://example.invalid/?secret=ignored' });
  const events = [];
  const enteredPersist = deferred(), durable = deferred();
  const service = openApi(async (...args) => {
    assert.deepEqual(args, [app, identity.token, identity.type]);
    events.push('delete');
    return { taskId: 'running-task' };
  });
  const result = trashTarget(service, app, target, async () => {
    events.push(['persist', target.trashState, target.taskId]);
    if (target.trashState === 'attempted') {
      enteredPersist.resolve();
      await durable.promise;
    }
  }, { verifyPresent: async proved => {
    assert.deepEqual(proved, identity);
    assert.equal(Object.isFrozen(proved), true);
    events.push('verify');
    return true;
  } });
  await enteredPersist.promise;
  assert.deepEqual(events, ['verify', ['persist', 'attempted', undefined]]);
  durable.resolve();
  assert.equal(await result, false);
  assert.deepEqual(events, ['verify', ['persist', 'attempted', undefined], 'delete', ['persist', 'polling', 'running-task']]);
  assert.equal(target.done, false);
});

test('OpenAPI single admission requires true proof, a concrete parent, and current auth', async () => {
  const service = openApi(unexpected);
  const target = fresh();
  await assert.rejects(trashTarget(service, app, target, unexpected), errorIs(409));
  await assert.rejects(trashTarget(service, app, fresh({ parent: '' }), unexpected, allow), errorIs(409));
  await assert.rejects(trashTarget(service, app, fresh({ parent: identity.token }), unexpected, allow), errorIs(409));
  assert.equal(await trashTarget(service, app, target, unexpected, { verifyPresent: () => false }), true);
  assert.equal(await trashTarget(service, app, target, unexpected, { verifyPresent: () => ({ present: true }) }), true);
  await assert.rejects(trashTarget(service, app, target, unexpected, {
    verifyPresent() {
      throw Object.assign(new ServiceError(428, secret), { code: 'FEISHU_DELETE_SCOPE_REQUIRED', recovery: secret });
    },
  }), error => errorIs(428)(error) && error.code === 'FEISHU_DELETE_SCOPE_REQUIRED');
  assert.equal(target.trashState, 'ready');
  assert.equal(target.done, false);
});

test('a changed target cannot borrow containment verified for another target', async () => {
  const target = fresh();
  await assert.rejects(trashTarget(openApi(unexpected), app, target, unexpected, {
    verifyPresent() {
      target.token = 'replacement-token';
      return true;
    },
  }), errorIs(409));
  assert.equal(target.trashState, 'ready');
});

for (const [name, response, state = 'attempted'] of [
  ['an acknowledged DELETE without task ID', () => ({}), 'succeeded'],
  ['a malformed task ID', () => ({ taskId: 'private-token\nraw-upstream-detail' })],
  ['a transport exception after possible dispatch', () => { throw new Error(secret); }],
]) {
  test(`${name} only permits reconciliation and is never resent after reloading`, async () => {
    const target = fresh();
    let saved;
    const service = openApi(response);
    assert.equal(await trashTarget(service, app, target, () => { saved = structuredClone(target); }, allow), true);
    assert.deepEqual(saved, fresh({ trashState: state }));
    assert.equal(await trashTarget(openApi(unexpected), app, saved, unexpected, { verifyPresent: unexpected }), true);
    assert.equal(saved.done, false);
  });
}

test('legacy plans and malformed attempt proofs are read-only on OpenAPI even when present', async () => {
  const service = openApi(unexpected);
  for (const target of [
    { ...identity },
    { ...identity, trashState: 'ready' },
    fresh({ trashState: undefined }),
    fresh({ trashProtocol: 'unknown-protocol' }),
    fresh({ taskId: null }),
    fresh({ taskId: 'bad/path' }),
  ]) {
    assert.equal(await trashTarget(service, app, target, unexpected, { verifyPresent: unexpected }), true);
  }
});

test('valid saved tasks, including legacy ones, are polled only and task success is not absence', async () => {
  const taskId = 'existing-task';
  const replies = ['process', 'success'];
  const service = openApi(unexpected, async (...args) => {
    assert.deepEqual(args, [app, taskId]);
    return replies.shift();
  });
  let target = { ...identity, taskId, done: false };
  assert.equal(await trashTarget(service, app, target, unexpected, { verifyPresent: unexpected }), false);
  let saved;
  assert.equal(await trashTarget(service, app, target, () => { saved = structuredClone(target); }), true);
  assert.deepEqual(saved, fresh({ taskId, trashState: 'succeeded' }));
  target = saved;
  assert.equal(await trashTarget(service, app, target, unexpected), true);
  assert.deepEqual(replies, []);
  assert.equal(target.done, false);
});

test('definitive rejection and failed tasks are sanitized and conservatively not replayed', async () => {
  const target = fresh();
  let saved;
  await assert.rejects(trashTarget(openApi(() => {
    throw Object.assign(new ServiceError(403, secret), { definitelyRejected: true, recovery: secret });
  }), app, target, () => { saved = structuredClone(target); }, allow), errorIs(403));
  assert.deepEqual(saved, fresh({ trashState: 'failed' }));
  assert.equal(await trashTarget(openApi(unexpected), app, saved, unexpected, { verifyPresent: unexpected }), true);

  const task = fresh({ taskId: 'failure-task', trashState: 'polling' });
  await assert.rejects(trashTarget(openApi(unexpected, () => 'fail'), app, task, () => { saved = structuredClone(task); }), errorIs(503));
  assert.deepEqual(saved, fresh({ taskId: 'failure-task', trashState: 'failed' }));
  assert.equal(await trashTarget(openApi(unexpected), app, saved, unexpected), true);
});

test('an inconclusive poll neither drops the task nor allows DELETE', async () => {
  const target = fresh({ taskId: 'resumable-task', trashState: 'polling' });
  await assert.rejects(trashTarget(openApi(unexpected, () => { throw new Error(secret); }), app, target, unexpected), errorIs(503));
  await assert.rejects(trashTarget(openApi(unexpected, () => secret), app, target, unexpected), errorIs(503));
  assert.equal(target.taskId, 'resumable-task');
  assert.equal(target.trashState, 'polling');
  assert.equal(await trashTarget(openApi(unexpected, () => 'process'), app, target, unexpected), false);
});

test('persistence errors before or after DELETE cannot let an unsaved task ID cause replay', async () => {
  const target = fresh();
  const brokenStore = () => { throw new Error(secret); };
  await assert.rejects(trashTarget(openApi(unexpected), app, target, brokenStore, allow), errorIs(503));

  const another = fresh();
  let saved;
  await assert.rejects(trashTarget(openApi(() => ({ taskId: 'lost-on-restart' })), app, another, () => {
    if (another.taskId) brokenStore();
    saved = structuredClone(another);
  }, allow), errorIs(503));
  assert.deepEqual(saved, fresh({ trashState: 'attempted' }));
  assert.equal(await trashTarget(openApi(unexpected), app, saved, unexpected, { verifyPresent: unexpected }), true);
});

test('a root or app switch while persisting prevents DELETE at the request boundary', async t => {
  const target = fresh();
  const write = t.mock.fn();
  let current = true, saved;
  await assert.rejects(trashTarget(openApi(write), app, target, async () => {
    saved = structuredClone(target);
    await Promise.resolve();
    current = false;
  }, {
    verifyPresent: () => current,
    assertCurrent() {
      if (!current) throw new ServiceError(409, secret);
    },
  }), errorIs(409));
  assert.equal(write.mock.callCount(), 0);
  assert.equal(saved.trashState, 'attempted');
});

test('a task poll checks current scope before the request and before saving its result', async t => {
  const target = fresh({ taskId: 'scoped-task', trashState: 'polling' });
  let current = true;
  const poll = t.mock.fn(() => { current = false; return 'success'; });
  const scope = { assertCurrent: () => current };
  const persist = t.mock.fn();
  await assert.rejects(trashTarget(openApi(unexpected, poll), app, target, persist, scope), errorIs(409));
  assert.equal(poll.mock.callCount(), 1);
  await assert.rejects(trashTarget(openApi(unexpected, poll), app, target, persist, scope), errorIs(409));
  assert.equal(poll.mock.callCount(), 1);
  assert.equal(persist.mock.callCount(), 0);
  assert.equal(target.trashState, 'polling');
});

test('missing OpenAPI storage and transport changes never fall back to legacy writes', async t => {
  const json = t.mock.fn();
  const broken = { binding: { transport: 'openapi', json } };
  await assert.rejects(trashTarget(broken, app, { ...identity }, unexpected, allow), errorIs(503));
  const cli = { binding: { json } };
  await assert.rejects(trashTarget(cli, app, fresh({ trashState: 'attempted' }), unexpected, allow), errorIs(503));
  assert.equal(json.mock.callCount(), 0);
});

test('the legacy branch preserves synchronous and asynchronous CLI deletion behavior', async () => {
  const taskId = 'cli-task';
  const responses = [{ data: { task_id: taskId } }, { data: { status: 'success', ready: true } }, { data: { deleted: true } }];
  const args = [];
  const service = { binding: { async json(...input) { args.push(input); return responses.shift(); } } };
  const target = { ...identity };
  const write = ['drive', '+delete', '--file-token', identity.token, '--type', identity.type, '--yes', '--as', 'user', '--json'];
  assert.equal(await trashTarget(service, app, target, save), false);
  assert.equal(target.taskId, taskId);
  assert.equal(await trashTarget(service, app, target, save), true);
  assert.equal(target.done, true);
  assert.equal(await trashTarget(service, app, { ...identity }, save), true);
  assert.deepEqual(args, [
    [write, app],
    [['drive', '+task_result', '--scenario', 'task_check', '--task-id', taskId, '--as', 'user', '--json'], app],
    [write, app],
  ]);
});

test('shared deletion serialization keeps queue order after rejection', async () => {
  const service = {};
  const first = deferred();
  const events = [];
  const a = serializeTrash(service, async () => {
    events.push('start-first');
    await first.promise;
    throw new Error('first failed');
  });
  const b = serializeTrash(service, () => { events.push('start-second'); return 'complete'; });
  await Promise.resolve();
  assert.deepEqual(events, ['start-first']);
  first.resolve();
  await assert.rejects(a, /first failed/);
  assert.equal(await b, 'complete');
  assert.deepEqual(events, ['start-first', 'start-second']);
});
