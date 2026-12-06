import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { FeishuDriveOpenApi } from '../server/feishu-drive-openapi.mjs';

const api = 'https://open.feishu.cn/open-apis/drive/v1';
const app = Object.freeze({ appId: 'cli_original', ownerOpenId: 'ou_original', profile: 'original' });
const secret = 'synthetic_private_user_grant';
const privateDetail = 'synthetic_private_upstream_detail';
const token = 'resource_token';
const taskId = '7360595374803812356';
const ok = data => Response.json({ code: 0, data });
const failure = (code, status = 200) => Response.json({ code, msg: privateDetail }, { status });

function fixture(result, getToken = () => secret) {
  const calls = [], authorizations = [];
  const drive = new FeishuDriveOpenApi((snapshot, signal) => {
    authorizations.push({ snapshot, signal });
    return getToken();
  }, { fetch: async (url, options) => {
    calls.push({ url, ...options });
    if (result instanceof Error) throw result;
    return typeof result === 'function' ? result(options) : result;
  } });
  return { drive, calls, authorizations };
}

function expectRequest(f, method, url) {
  assert.equal(f.calls.length, 1, 'one request: no retries, polling or follow-up reads');
  assert.equal(f.authorizations.length, 1);
  const [{ snapshot, signal }] = f.authorizations;
  assert.equal(snapshot, app, 'use the exact original user grant snapshot');
  assert.ok(signal instanceof AbortSignal);
  assert.deepEqual(f.calls[0], { url, method, signal, redirect: 'error', headers: { Authorization: `Bearer ${secret}` } });
}

function expectError(code, status, definitelyRejected) {
  return error => {
    assert.equal(error.code, `FEISHU_DRIVE_${code}`);
    assert.equal(error.status, status);
    assert.equal(error.definitelyRejected, definitelyRejected);
    assert.equal(error.cause, undefined);
    const rendered = inspect(error);
    for (const value of [secret, privateDetail, token, taskId]) assert.ok(!rendered.includes(value));
    return true;
  };
}
const unconfirmed = expectError('UNCONFIRMED', 503, false);
const invalid = expectError('INVALID_INPUT', 400, true);

const trashUrl = type => `${api}/files/${token}?type=${type}&async=true`;
const taskUrl = `${api}/files/task_check?task_id=${taskId}`;

test('Drive recycles only the consumer-supported resource types via async DELETE', async () => {
  for (const [type, data, result] of [
    ['doc', {}, {}], // Legacy /docs/ consumer maps its URL to the Drive type doc.
    ['docx', {}, {}],
    ['file', {}, {}],
    ['file', { task_id: taskId }, { taskId }],
    ['folder', { task_id: taskId, url: `https://untrusted.invalid/${privateDetail}` }, { taskId }],
  ]) {
    const f = fixture(ok(data));
    assert.deepEqual(await f.drive.trash(app, token, type), result);
    expectRequest(f, 'DELETE', trashUrl(type));
  }
});

test('Drive task status is read once using the same user authorization path and documented statuses', async () => {
  for (const status of ['process', 'success', 'fail']) {
    const f = fixture(ok({ status, url: `https://untrusted.invalid/${privateDetail}` }));
    assert.equal(await f.drive.trashStatus(app, taskId), status);
    expectRequest(f, 'GET', taskUrl);
  }
});

test('Drive rejects invalid trash and task inputs before authorization or fetch', async () => {
  const f = fixture(new Error('must not dispatch'));
  const invalidIds = [undefined, null, '', 123, {}, [], `https://untrusted.invalid/${privateDetail}`, '..',
    '../folder', 'x%2fy', 'x?type=folder', 'x&task_id=other', 'x#section', 'x\n', 'x'.repeat(201)];
  for (const id of invalidIds) {
    await assert.rejects(f.drive.trash(app, id, 'docx'), invalid);
    await assert.rejects(f.drive.trashStatus(app, id), invalid);
  }
  for (const type of [undefined, null, {}, 'DOCX', 'docs', 'wiki', 'shortcut', 'sheet', 'bitable', 'file&async=false']) {
    await assert.rejects(f.drive.trash(app, token, type), invalid);
  }
  assert.deepEqual(f.authorizations, []);
  assert.deepEqual(f.calls, []);
});

test('Drive sanitizes explicit service rejections, without inferring a completed recycle', async () => {
  for (const [businessCode, httpStatus, code, status] of [
    [1061005, 401, 'REAUTHORIZE', 428],
    [99991672, 200, 'REAUTHORIZE', 428],
    [1061004, 403, 'PERMISSION_DENIED', 403],
    [1062501, 403, 'PERMISSION_DENIED', 403],
    [1062502, 403, 'PERMISSION_DENIED', 403],
    [1061002, 400, 'INVALID_INPUT', 400],
    [99991400, 429, 'RATE_LIMIT', 429],
  ]) {
    const f = fixture(failure(businessCode, httpStatus));
    await assert.rejects(f.drive.trash(app, token, 'folder'), expectError(code, status, true));
    expectRequest(f, 'DELETE', trashUrl('folder'));
  }
  const statusRead = fixture(failure(1061003, 404));
  await assert.rejects(statusRead.drive.trashStatus(app, taskId), unconfirmed);
  expectRequest(statusRead, 'GET', taskUrl);
});

test('Drive leaves network, 5xx, unknown and contradictory delete responses ambiguous and never retries', async () => {
  for (const response of [
    new Error(`${secret} ${privateDetail}`),
    failure(1061001, 400), // Documented internal errors/timeouts can use HTTP 400.
    failure(1061045, 400), // Documented resource contention cannot trigger an internal retry.
    failure(1061007), failure(1061003, 404), failure(1065200, 400), // None establishes scoped absence.
    failure(1061004, 502), failure(0, 503),
    failure(432123, 200), failure(432123, 400), failure(432123, 403), failure(432123, 404),
    failure('0'), failure(0, 400), new Response(null, { status: 404 }),
    new Response(privateDetail), Response.json({ data: {}, msg: privateDetail }),
  ]) {
    const f = fixture(response);
    await assert.rejects(f.drive.trash(app, token, 'docx'), unconfirmed);
    expectRequest(f, 'DELETE', trashUrl('docx'));
  }
});

test('Drive rejects malformed code-0 responses and unknown task statuses', async () => {
  for (const [type, data] of [
    ['folder', undefined], ['folder', null], ['folder', {}],
    ['folder', { taskId }], ['folder', { task_id: 736059537 }],
    ['file', { task_id: '' }], ['file', { task_id: null }],
    ['folder', { task_id: `https://untrusted.invalid/${privateDetail}` }],
    ['folder', { task_id: `${taskId}&task_id=${privateDetail}` }],
    ['docx', undefined], ['docx', null], ['docx', []], ['docx', privateDetail],
  ]) {
    const f = fixture(ok(data));
    await assert.rejects(f.drive.trash(app, token, type), unconfirmed);
    expectRequest(f, 'DELETE', trashUrl(type));
  }
  for (const response of [
    ...[undefined, null, [], {}, { status: null }, { status: 0 }, { status: 'Success' }, { status: 'success ' },
      { status: 'failed' }, { status: 'processing' }, { status: privateDetail }, { ready: true }].map(ok),
    failure(0, 500), failure(432123, 404), failure('0'), new Response(privateDetail), new Error(privateDetail),
  ]) {
    const f = fixture(response);
    await assert.rejects(f.drive.trashStatus(app, taskId), unconfirmed);
    expectRequest(f, 'GET', taskUrl);
  }
});

test('Drive distinguishes pre-dispatch grant or cancellation failures from an interrupted delete', async () => {
  const noGrant = fixture(undefined, () => { throw Object.assign(new Error(privateDetail), { status: 428 }); });
  await assert.rejects(noGrant.drive.trash(app, token, 'docx'), expectError('REAUTHORIZE', 428, true));
  await assert.rejects(noGrant.drive.trashStatus(app, taskId), expectError('REAUTHORIZE', 428, true));
  assert.deepEqual(noGrant.calls, []);

  const beforeDispatch = new AbortController();
  beforeDispatch.abort(new Error(privateDetail));
  const stopped = fixture(undefined);
  await assert.rejects(stopped.drive.trash(app, token, 'docx', beforeDispatch.signal), expectError('ABORTED', 503, true));
  await assert.rejects(stopped.drive.trashStatus(app, taskId, beforeDispatch.signal), expectError('ABORTED', 503, true));
  assert.deepEqual(stopped.authorizations, []);
  assert.deepEqual(stopped.calls, []);

  const afterDispatch = new AbortController();
  const sent = fixture(({ signal }) => {
    afterDispatch.abort(new Error(privateDetail));
    signal.throwIfAborted();
    throw new Error('signal did not propagate');
  });
  await assert.rejects(sent.drive.trash(app, token, 'docx', afterDispatch.signal), unconfirmed);
  expectRequest(sent, 'DELETE', trashUrl('docx'));
  assert.equal(sent.calls[0].signal.aborted, true);
});
