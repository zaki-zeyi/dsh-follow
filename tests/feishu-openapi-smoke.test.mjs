import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runFeishuOpenApiSmoke } from '../scripts/feishu-openapi-smoke.mjs';

const appId = 'cli_test123', appSecret = 'test-secret';
const folderUrl = 'https://fixture.feishu.cn/drive/folder/fixtureFolder';
const url = 'https://accounts.feishu.cn/oauth/test/confirm';
const docUrl = 'https://fixture.feishu.cn/docx/testDoc';
const initial = { verification_uri_complete: url, device_code: 'device-fixture', interval: 2, expires_in: 60 };
const grant = { access_token: 'user-fixture', refresh_token: 'refresh-fixture', token_type: 'Bearer' };
const refreshed = { ...grant, access_token: 'rotated-user-fixture' };
const owner = { code: 0, data: { open_id: 'ou_fixture1' } };

function fixture(responses, confirmWrite = async () => true) {
  const calls = [], waited = [], shown = [];
  let ms = 0;
  const run = (overrides = {}) => runFeishuOpenApiSmoke({
    appId, appSecret, folderUrl, confirmWrite, showAuthorization: data => { shown.push(data); },
    now: () => ms, wait: async duration => { ms += duration; waited.push(duration); },
    fetch(target, options) {
      assert.equal(options.redirect, 'error');
      const data = options.body instanceof URLSearchParams ? Object.fromEntries(options.body) : options.body && JSON.parse(options.body);
      calls.push({ target, method: options.method, authorization: options.headers.Authorization, data });
      const response = responses.shift();
      if (response instanceof Error) throw response;
      assert.notEqual(response, undefined, `unexpected fetch: ${target}`);
      return typeof response === 'function' ? response(data) : Response.json(response);
    }, ...overrides,
  });
  return { run, calls, waited, shown };
}

test('symlinked launch is not mistaken for an import', { skip: process.platform === 'win32' }, t => {
  const directory = mkdtempSync(join(tmpdir(), 'feishu-openapi-smoke-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const entry = join(directory, 'smoke.mjs');
  symlinkSync(fileURLToPath(new URL('../scripts/feishu-openapi-smoke.mjs', import.meta.url)), entry, 'file');
  const run = spawnSync(process.execPath, [entry], { encoding: 'utf8', timeout: 5_000 });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stdout, /本机终端/);
});

test('confirms local scan, refresh and same identity, then creates and verifies only one test document', async () => {
  let title, before, after;
  const { run, calls, shown, waited } = fixture([
    initial, { error: 'authorization_pending' }, { error: 'slow_down' }, grant, owner, refreshed, owner,
    data => {
      assert.equal(data.parent_token, 'fixtureFolder');
      title = /<title>([^<]+)<\/title>/.exec(data.content)[1];
      before = data.content;
      return Response.json({ code: 0, data: { document: { url: docUrl } } });
    },
    () => Response.json({ code: 0, data: { document: { title, content: before, revision_id: 3 } } }),
    data => {
      assert.equal(data.revision_id, 3);
      assert.equal(data.block_id, '-1');
      after = before + data.content;
      return Response.json({ code: 0, data: {} });
    },
    () => Response.json({ code: 0, data: { document: { title, content: after, revision_id: 4 } } }),
  ]);
  assert.deepEqual(await run(), { phase: 'readback', code: 'PASS' });
  assert.deepEqual(shown, [{ url, userCode: undefined }]);
  assert.deepEqual(waited, [2000, 2000, 7000]);
  assert.equal(calls[0].authorization, `Basic ${Buffer.from(`${appId}:${appSecret}`).toString('base64')}`);
  assert.equal(calls[0].data.client_id, appId);
  assert.equal(calls[0].target, 'https://accounts.feishu.cn/oauth/v1/device_authorization');
  assert.equal(calls[3].data.device_code, initial.device_code);
  assert.equal(calls[5].data.refresh_token, grant.refresh_token);
  assert.equal(calls[6].authorization, 'Bearer rotated-user-fixture');
  assert.deepEqual(calls.slice(7).map(call => call.method), ['POST', 'POST', 'PUT', 'POST']);
  assert.ok(calls.slice(7).every(call => call.authorization === 'Bearer rotated-user-fixture'));
});

test('refuses to write without explicit confirmation or with changed identity', async () => {
  const declined = fixture([initial, grant, owner, refreshed, owner], async () => false);
  assert.deepEqual(await declined.run(), { code: 'WRITE_NOT_CONFIRMED', phase: 'confirm' });
  const changed = fixture([initial, grant, owner, refreshed, { code: 0, data: { open_id: 'ou_other' } }]);
  await assert.rejects(changed.run(), error => error.code === 'IDENTITY_CHANGED');
  for (const { calls } of [declined, changed]) assert.ok(calls.every(call => !call.target.includes('docs_ai')));
});

test('rejects non-Feishu URLs before showing a code or contacting an untrusted site', async () => {
  const { run, calls, shown } = fixture([{ ...initial, verification_uri_complete: 'https://accounts.feishu.cn.other.org/' }]);
  await assert.rejects(run({ folderUrl: 'https://fixture.feishu.cn.other.org/drive/folder/fixture' }), error => error.code === 'INVALID_TEST_APP_OR_FOLDER');
  assert.equal(calls.length, 0);
  await assert.rejects(run(), error => error.code === 'DEVICE_START_REJECTED');
  assert.equal(calls.length, 1);
  assert.deepEqual(shown, []);
});

test('unsupported token type does not trigger a protocol downgrade', async () => {
  const { run, calls } = fixture([initial, { ...grant, token_type: 'DPoP' }]);
  await assert.rejects(run(), error => error.code === 'TOKEN_TYPE_UNSUPPORTED');
  assert.equal(calls.length, 2);
});

test('ambiguous create is not repeated and only a local title and safe result are emitted', async () => {
  const { run, calls } = fixture([initial, grant, owner, refreshed, owner, new Error(`do not expose ${appSecret}`)]);
  const summary = await run();
  assert.equal(summary.phase, 'create');
  assert.equal(summary.code, 'CHECK_TEST_FOLDER');
  assert.match(summary.title, /^行研 OpenAPI 验收 /);
  assert.ok(!JSON.stringify(summary).includes(appSecret));
  assert.equal(calls.filter(call => call.target.endsWith('/v1/documents')).length, 1);
});
