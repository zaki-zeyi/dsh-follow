import assert from 'node:assert/strict';
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { inspect } from 'node:util';
import { test } from 'node:test';
import { FeishuDriveOpenApi } from '../server/feishu-drive-openapi.mjs';

const app = Object.freeze({ appId: 'cli_testApp', ownerOpenId: 'ou_original', profile: 'original' });
const api = 'https://open.feishu.cn/open-apis/drive/v1';
const parent = 'fixture_folder';
const secret = 'synthetic_Bearer_secret';
const privateDetail = 'synthetic_private_upstream_detail';
const docUrl = 'https://team.feishu.cn/docx/fixture_doc';
const fileUrl = 'https://team.feishu.cn/file/fixture_file';
const ok = data => Response.json({ code: 0, data });
const failure = (code, status = 200) => Response.json({ code, msg: privateDetail }, { status });
const page = (files, next) => ok({ files, has_more: next !== undefined, ...(next === undefined ? {} : { next_page_token: next }) });
const doc = (name = '报告.docx', token = 'fixture_doc', url = docUrl) => ({ token, type: 'docx', name, url });
const rawFile = (name = '原始资料', url = fileUrl) => ({ token: 'fixture_file', type: 'file', name, url });
const meta = (url = fileUrl, title = '原始资料', doc_type = 'file', doc_token = 'fixture_file') => ok({ metas: [{ doc_token, doc_type, title, url }] });
const metaBody = (doc_token, doc_type, with_url = true) => ({ request_docs: [{ doc_token, doc_type }], with_url });
const MiB = 1024 * 1024;

function fixture(responses, provider = () => secret) {
  const calls = [], authorizations = [];
  const drive = new FeishuDriveOpenApi((snapshot, signal) => {
    authorizations.push({ snapshot, signal });
    return provider(snapshot, signal);
  }, { fetch: async (url, options) => {
    const { method, signal, headers, redirect, body } = options;
    calls.push({ url: new URL(url), method, signal, headers, redirect, body: typeof body === 'string' ? JSON.parse(body) : body });
    const response = responses.shift();
    if (response instanceof Error) throw response;
    if (typeof response === 'function') return response(options);
    return response;
  } });
  return { drive, calls, authorizations };
}

function verifyTransport({ calls, authorizations }) {
  for (const { snapshot, signal } of authorizations) {
    assert.equal(snapshot, app);
    assert.ok(signal instanceof AbortSignal);
  }
  for (const { url, headers, redirect, signal } of calls) {
    assert.equal(url.origin, 'https://open.feishu.cn');
    assert.ok(redirect === 'error' && authorizations.some(auth => auth.signal === signal));
    assert.equal(headers.Authorization, `Bearer ${secret}`);
    assert.ok(!url.href.includes(secret));
  }
}

function status(expected, definite, ...redactions) {
  return error => {
    assert.equal(error.status, expected);
    if (definite !== undefined) assert.equal(error.definitelyRejected, definite);
    const rendered = inspect(error);
    for (const text of [secret, privateDetail, ...redactions]) assert.ok(!rendered.includes(text));
    assert.equal(error.cause, undefined);
    return true;
  };
}

async function localFile(t, sizeOrContents) {
  const directory = await mkdtemp(join(tmpdir(), 'feishu-drive-fixture-'));
  t.after(() => rm(directory, { recursive: true }));
  const path = join(directory, 'synthetic-private-path.bin');
  await writeFile(path, typeof sizeOrContents === 'number' ? '' : sizeOrContents);
  if (typeof sizeOrContents === 'number') await truncate(path, sizeOrContents);
  return path;
}

function fields(call) {
  assert.ok(call.body instanceof FormData);
  assert.equal(call.headers['Content-Type'], undefined, 'fetch must set the multipart boundary');
  return Object.fromEntries([...call.body].filter(([field]) => field !== 'file'));
}

const endpoint = call => `${call.url.origin}${call.url.pathname}`;

test('Drive lists explicit child/root scopes and uses one original user grant for all pages', async () => {
  const item = doc('报告.docx', 'fixture_doc', `${docUrl}/?signature=${privateDetail}#other-secret`);
  const folder = { token: 'nested', name: '目录', type: 'folder', parent_token: parent, url: 'https://team.feishu.cn/drive/folder/nested', modified_time: '12345' };
  const shortcut = { token: 'shortcut', type: 'shortcut', name: '快捷方式', shortcut_info: { target_type: 'docx', target_token: 'fixture_doc' }, url: docUrl };
  const f = fixture([page([item], 'cursor+/=&folder_token=wrong'), page([folder, shortcut]), ok({ files: [] })]);
  assert.deepEqual(await f.drive.list(app, parent), [{ ...item, url: docUrl }, folder, shortcut]);
  assert.deepEqual(await f.drive.list(app, ''), []);
  assert.equal(f.authorizations.length, 2);
  assert.equal(f.calls[0].signal, f.calls[1].signal);
  assert.ok(f.calls.every(call => call.method === 'GET' && endpoint(call) === `${api}/files` && call.body === undefined));
  assert.deepEqual(f.calls.map(call => Object.fromEntries(call.url.searchParams)), [
    { folder_token: parent, page_size: '200' },
    { folder_token: parent, page_size: '200', page_token: 'cursor+/=&folder_token=wrong' },
    { folder_token: '', page_size: '200' },
  ]);
  verifyTransport(f);
});

test('Drive never returns a partial list, including after an apparent match', async () => {
  for (const [label, responses, calls] of [
    ['missing has_more', [ok({ files: [] })], 1],
    ['nonboolean has_more', [ok({ files: [], has_more: 'false' })], 1],
    ['missing files', [ok({ has_more: false })], 1],
    ['missing next_page_token', [ok({ files: [], has_more: true, page_token: 'not-documented-response-field' })], 1],
    ['contradictory cursor on terminal page', [ok({ files: [], has_more: false, next_page_token: 'unexpected' })], 1],
    ['repeated page cursor', [page([doc()], 'repeated'), page([], 'repeated')], 2],
    ['duplicate entry across pages', [page([doc()], 'next'), page([doc()])], 2],
    ['invalid record after a match', [page([doc()], 'next'), page([{ name: 'broken', type: 'docx' }])], 2],
    ['wrong parent', [page([{ ...doc(), parent_token: 'wrong' }])], 1],
    ['failed HTTP response after a match', [page([doc()], 'next'), failure(1061001, 500)], 2],
  ]) {
    const f = fixture(responses);
    await assert.rejects(f.drive.find(app, parent, '报告'), status(503, false), label);
    assert.equal(f.calls.length, calls, label);
    assert.ok(f.calls.every(call => call.method === 'GET'));
  }
  const root = fixture([page([], 'unexpected')]);
  await assert.rejects(root.drive.list(app, ''), status(503, false));
  assert.equal(root.calls.length, 1, 'the API does not paginate the root listing');
  const uniquePages = fixture(Array.from({ length: 100 }, (_, i) => page([], `cursor_${i}`)));
  await assert.rejects(uniquePages.drive.list(app, parent), status(503, false));
  assert.equal(uniquePages.calls.length, 100, 'page budget exhaustion is not a successful empty list');
});

test('document and upload lookup use exact titles, fully paginate, and never guess a URL', async () => {
  const f = fixture([
    page([rawFile('报告')], 'next'), page([doc()]),
    page([rawFile('原始资料.docx')]),
    page([rawFile('原始资料', `https://evil.invalid/file/fixture_file?${privateDetail}`)]),
    meta(`${fileUrl}#${privateDetail}`),
  ]);
  assert.equal(await f.drive.find(app, parent, '报告'), docUrl);
  assert.equal(await f.drive.findFile(app, parent, '原始资料'), undefined);
  assert.equal(await f.drive.findFile(app, parent, '原始资料'), fileUrl);
  assert.deepEqual(f.calls[4].body, metaBody('fixture_file', 'file'));
  assert.equal(endpoint(f.calls[4]), `${api}/metas/batch_query`);
  assert.equal(f.calls[3].signal, f.calls[4].signal);
  assert.equal(f.authorizations.length, 3);
  verifyTransport(f);
});

test('lookup rejects duplicate matches and refuses ambiguous undocumented shortcuts', async () => {
  const f = fixture([
    page([doc()], 'next'), page([doc('报告', 'another_doc', 'https://team.feishu.cn/docx/another_doc')]),
    page([rawFile(), { ...rawFile(), token: 'another_file' }]),
    page([{ token: 'shortcut', type: 'shortcut', name: '报告' }]),
    page([{ token: 'shortcut', type: 'shortcut', name: '报告', shortcut_info: { target_token: 'fixture_doc', target_type: 'docx' } }]),
    meta(docUrl, '报告', 'Docx', 'fixture_doc'),
  ]);
  await assert.rejects(f.drive.find(app, parent, '报告'), status(409, false));
  await assert.rejects(f.drive.findFile(app, parent, '原始资料'), status(409, false));
  await assert.rejects(f.drive.find(app, parent, '报告'), status(503, false));
  assert.equal(await f.drive.find(app, parent, '报告'), docUrl);
  assert.deepEqual(f.calls.at(-1).body, metaBody('fixture_doc', 'docx'));
});

test('metadata requires the requested resource and a direct official URL, with no private parameters', async () => {
  const f = fixture([
    meta(`${fileUrl}?auth=${privateDetail}#other`, '原始资料', 'File'),
    meta(`https://account:${privateDetail}@team.feishu.cn/file/fixture_file`),
    meta(`https://team.feishu.cn.evil.invalid/file/fixture_file?${privateDetail}`),
    meta(`https://team.feishu.cn:443/file/fixture_file?${privateDetail}`),
    meta('https://team.feishu.cn/drive/file/unrelated'),
    meta(fileUrl, '原始资料', 'file', 'unrelated'),
    ok({ metas: [], failed_list: [{ token: 'fixture_file', code: 970003, msg: privateDetail }] }),
    ok({ failed_list: [{ token: 'fixture_file', code: 970005 }] }),
    ok({ metas: [{ doc_token: 'fixture_file', doc_type: 'file', title: '原始资料' }] }),
  ]);
  const lookup = () => f.drive.metadata(app, 'fixture_file', 'file');
  assert.deepEqual(await lookup(), { doc_token: 'fixture_file', doc_type: 'file', title: '原始资料', url: fileUrl });
  for (let i = 0; i < 5; i++) await assert.rejects(lookup(), status(503, false));
  await assert.rejects(lookup(), status(403, true));
  await assert.rejects(lookup(), status(404, true));
  await assert.rejects(lookup(), status(503, false));
  assert.ok(f.calls.every(call => call.url.href === `${api}/metas/batch_query`));
});

test('createFolder uses the documented token field and only retries by its caller after definite rejection', async () => {
  const f = fixture([
    ok({ token: 'new_folder', url: 'https://untrusted.invalid' }),
    new Error(`request failed: ${secret} at ${api}/files/create_folder?details=${privateDetail}`),
    ok({ folder_token: 'unverified_alias' }),
    failure(1061001), failure(99991672, 502),
    failure(99991679), failure(1061004), failure(1061002), failure(1061044), failure(99991400),
    new Response(null, { status: 401 }),
  ]);
  await assert.rejects(f.drive.createFolder(app, undefined, '新目录'), status(400, true));
  await assert.rejects(f.drive.createFolder(app, 'wrong?token', '新目录'), status(400, true));
  await assert.rejects(f.drive.createFolder(app, '', '甲'.repeat(86)), status(400, true));
  assert.deepEqual(f.authorizations, []);
  assert.equal(await f.drive.createFolder(app, '', ' 新目录 '), 'new_folder');
  for (const [index, code] of [503, 503, 503, 503, 428, 403, 400, 404, 429, 428].entries()) {
    await assert.rejects(f.drive.createFolder(app, parent, '新目录'), status(code, code !== 503));
    assert.equal(f.calls.length, index + 2, 'one mutation attempt per invocation');
  }
  assert.ok(f.calls.every(call => call.method === 'POST' && endpoint(call) === `${api}/files/create_folder`));
  assert.deepEqual(f.calls[0].body, { folder_token: '', name: '新目录' });
  assert.deepEqual(f.calls[1].body, { folder_token: parent, name: '新目录' });
  verifyTransport(f);
});

test('a missing, malformed, or canceled user grant cannot send a Drive request', async () => {
  for (const [provider, code] of [
    [() => `Bearer ${secret}\r\nX-bad: ${privateDetail}`, 428],
    [() => ({}), 428],
    [() => { throw Object.assign(new Error(privateDetail), { status: 428 }); }, 428],
    [() => { throw new Error(secret); }, 503],
  ]) {
    const f = fixture([], provider);
    await assert.rejects(f.drive.createFolder(app, '', '新目录'), status(code, true));
    assert.equal(f.calls.length, 0);
  }
  const f = fixture([]);
  const caller = new AbortController();
  caller.abort(new Error(privateDetail));
  await assert.rejects(f.drive.createFolder(app, '', '新目录', caller.signal), status(503, true));
  assert.equal(f.calls.length, 0);
  assert.equal(f.authorizations.length, 0);
});

test('the configured deadline prevents a delayed user grant from dispatching a write', async () => {
  let authorizedSignal, grant, calls = 0;
  const drive = new FeishuDriveOpenApi((snapshot, signal) => {
    assert.equal(snapshot, app);
    authorizedSignal = signal;
    grant = delay(25, secret);
    return grant;
  }, { timeout: 1, fetch: () => { calls++; return ok({ token: 'late_folder' }); } });
  await assert.rejects(drive.createFolder(app, parent, '新目录'), status(503, true));
  assert.equal(authorizedSignal.aborted, true);
  await grant;
  assert.equal(calls, 0);
});

test('cancellation at fetch time cannot prove that folder creation did not happen', async () => {
  const caller = new AbortController();
  const f = fixture([({ signal }) => {
    caller.abort(new Error(privateDetail));
    signal.throwIfAborted();
  }]);
  await assert.rejects(f.drive.createFolder(app, parent, '新目录', caller.signal), status(503, false));
  assert.equal(f.calls.length, 1);
});

test('rename uses verified resource types and preserves a file extension unless allowed', async () => {
  const f = fixture([
    ok({}), meta(undefined, '旧标题.PDF'), ok(undefined), meta(undefined, '旧标题.PDF'), ok({}), ok({}),
  ]);
  await f.drive.rename(app, `${docUrl}?token=${privateDetail}`, ' 新报告 ');
  await f.drive.rename(app, fileUrl, '新文件');
  await assert.rejects(f.drive.rename(app, fileUrl, '新文件.txt'), status(400, true));
  await f.drive.rename(app, fileUrl, '新文件.txt', 'allow');
  await f.drive.rename(app, 'https://team.feishu.cn/drive/folder/nested', '新目录');
  for (const url of [
    'https://team.feishu.cn/wiki/wiki_node', 'https://team.feishu.cn/docs/old_doc',
    'https://team.feishu.cn:444/docx/doc', `https://team.feishu.cn@untrusted.invalid/docx/${privateDetail}`,
    'https://team.feishu.cn/docx/../file/fixture_file', 'https://team.feishu.cn/file/file%2fother',
  ]) await assert.rejects(f.drive.rename(app, url, '不修改'), status(400, true));
  assert.deepEqual(f.calls.map(call => [call.method, call.url.pathname.split('/').slice(-2).join('/'), call.url.searchParams.get('type'), call.body]), [
    ['PATCH', 'files/fixture_doc', 'docx', { new_title: '新报告' }],
    ['POST', 'metas/batch_query', null, metaBody('fixture_file', 'file', false)],
    ['PATCH', 'files/fixture_file', 'file', { new_title: '新文件.PDF' }],
    ['POST', 'metas/batch_query', null, metaBody('fixture_file', 'file', false)],
    ['PATCH', 'files/fixture_file', 'file', { new_title: '新文件.txt' }],
    ['PATCH', 'files/nested', 'folder', { new_title: '新目录' }],
  ]);
  verifyTransport(f);
});

test('single upload uses documented multipart form data and token-bound metadata lookup', async t => {
  const path = await localFile(t, 'synthetic file bytes');
  const f = fixture([ok({ file_token: 'fixture_file', url: `https://untrusted.invalid/?${privateDetail}` }), meta()]);
  assert.equal(await f.drive.upload(app, parent, '原始资料', path), fileUrl);
  assert.deepEqual(f.calls.map(call => [call.method, endpoint(call)]), [['POST', `${api}/files/upload_all`], ['POST', `${api}/metas/batch_query`]]);
  const [upload, lookup] = f.calls;
  assert.deepEqual(fields(upload), { file_name: '原始资料', parent_type: 'explorer', parent_node: parent, size: '20' });
  assert.equal(upload.body.get('file').name, '原始资料');
  assert.equal(await upload.body.get('file').text(), 'synthetic file bytes');
  assert.deepEqual(lookup.body, metaBody('fixture_file', 'file'));
  assert.equal(f.authorizations.length, 1);
  verifyTransport(f);
});

test('upload_all accepts the exact 20 MiB cutoff and refuses over 100 MiB without a Drive request', async t => {
  const exact = await localFile(t, 20 * MiB), tooLarge = await localFile(t, 100 * MiB + 1);
  const f = fixture([ok({ file_token: 'fixture_file' }), meta()]);
  assert.equal(await f.drive.upload(app, parent, '原始资料', exact), fileUrl);
  assert.equal(endpoint(f.calls[0]), `${api}/files/upload_all`);
  assert.equal(f.calls[0].body.get('file').size, 20 * MiB);
  await assert.rejects(f.drive.upload(app, parent, '原始资料', tooLarge), status(413, true, tooLarge));
  await assert.rejects(f.drive.upload(app, parent, '原始资料', join(tooLarge, 'missing')), status(400, true, tooLarge));
  await assert.rejects(f.drive.upload(app, '', '原始资料', exact), status(400, true, exact));
  assert.equal(f.calls.length, 2);
});

test('chunked upload stages the documented zero-based parts and finishes exactly once', async t => {
  const size = 20 * MiB + 7, block = 4 * MiB, count = 6;
  const path = await localFile(t, size);
  const f = fixture([ok({ upload_id: 'synthetic_session', block_size: block, block_num: count }),
    ...Array.from({ length: count }, () => ok(undefined)), ok({ file_token: 'fixture_file' }), meta()]);
  assert.equal(await f.drive.upload(app, parent, '原始资料', path), fileUrl);
  assert.deepEqual(f.calls.map(endpoint), [`${api}/files/upload_prepare`, ...Array(count).fill(`${api}/files/upload_part`),
    `${api}/files/upload_finish`, `${api}/metas/batch_query`]);
  assert.deepEqual(f.calls[0].body, { file_name: '原始资料', parent_type: 'explorer', parent_node: parent, size });
  for (const [i, call] of f.calls.slice(1, 1 + count).entries()) {
    const size = i === count - 1 ? 7 : block;
    assert.deepEqual(fields(call), { upload_id: 'synthetic_session', seq: String(i), size: String(size) });
    assert.equal(call.body.get('file').size, size);
  }
  assert.deepEqual(f.calls.at(-2).body, { upload_id: 'synthetic_session', block_num: count });
  assert.deepEqual(f.calls.at(-1).body, metaBody('fixture_file', 'file'));
  assert.equal(f.authorizations.length, 1);
  verifyTransport(f);
});

test('upload finish transport ambiguity and post-commit metadata failures preserve the pending write', async t => {
  const path = await localFile(t, 20 * MiB + 1);
  const initialize = () => ok({ upload_id: 'synthetic_session', block_size: 20 * MiB, block_num: 2 });
  const f = fixture([initialize(), ok({}), ok({}), new Error(`${secret} ${privateDetail}`)]);
  await assert.rejects(f.drive.upload(app, parent, '原始资料', path), status(503, false, 'synthetic_session'));
  assert.deepEqual(f.calls.map(endpoint).slice(-1), [`${api}/files/upload_finish`]);
  assert.equal(f.calls.length, 4);
  const small = await localFile(t, 'synthetic');
  const afterCommit = fixture([ok({ file_token: 'fixture_file' }), failure(99991679)]);
  await assert.rejects(afterCommit.drive.upload(app, parent, '原始资料', small), status(503, false, 'fixture_file'));
  assert.deepEqual(afterCommit.calls.map(endpoint), [`${api}/files/upload_all`, `${api}/metas/batch_query`]);
  const ambiguousSingle = fixture([new Response('bad JSON')]);
  await assert.rejects(ambiguousSingle.drive.upload(app, parent, '原始资料', small), status(503, false));
  assert.equal(ambiguousSingle.calls.length, 1);
});

test('invalid multipart staging or a changed local file never sends upload_finish', async t => {
  const path = await localFile(t, 20 * MiB + 1);
  const badPlan = fixture([ok({ upload_id: 'synthetic_session', block_size: 20 * MiB, block_num: 3 })]);
  await assert.rejects(badPlan.drive.upload(app, parent, '原始资料', path), status(503, true, 'synthetic_session'));
  assert.equal(badPlan.calls.length, 1);
  const changed = fixture([ok({ upload_id: 'synthetic_session', block_size: 20 * MiB, block_num: 2 }), async () => {
    await truncate(path, 20 * MiB);
    return ok(undefined);
  }]);
  await assert.rejects(changed.drive.upload(app, parent, '原始资料', path), status(400, true, path));
  assert.deepEqual(changed.calls.map(endpoint), [`${api}/files/upload_prepare`, `${api}/files/upload_part`]);
});
