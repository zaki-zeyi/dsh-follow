import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FeishuDocumentsOpenApi } from '../server/feishu-documents-openapi.mjs';

const app = { appId: 'cli_testApp', ownerOpenId: 'ou_original' };
const link = 'https://fixture.feishu.cn/docx/testDoc';
const api = 'https://open.feishu.cn/open-apis/docs_ai/v1';
const ok = data => Response.json({ code: 0, data });

function fixture(responses) {
  const calls = [], authorizations = [];
  const docs = new FeishuDocumentsOpenApi(application => {
    authorizations.push(application);
    return 'synthetic-token';
  }, { fetch: (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer synthetic-token');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    calls.push({ url, method: options.method, body: options.body && JSON.parse(options.body) });
    const response = responses.shift();
    if (response instanceof Error) throw response;
    return response;
  } });
  return { docs, calls, authorizations };
}

test('DocxXML create uses the original application and escapes the title, not the body', async () => {
  const { docs, calls, authorizations } = fixture([ok({ document: { url: link } })]);
  assert.equal(await docs.create(app, 'folder_1', '公司 <甲> & 乙', '<h1>总摘要</h1>'), link);
  assert.deepEqual(authorizations, [app]);
  assert.deepEqual(calls, [{ url: `${api}/documents`, method: 'POST', body: {
    format: 'xml', content: '<title>公司 &lt;甲&gt; &amp; 乙</title>\n<h1>总摘要</h1>',
    parent_token: 'folder_1', extra_param: '{"open_create_async":true}',
  } }]);
});

test('an accepted create is checked by GET and never reissued', async () => {
  const { docs, calls, authorizations } = fixture([
    ok({ task: { task_id: 'task_1', status: 'processing' } }),
    ok({ task: { task_id: 'task_1', status: 'succeeded', result: { create_document: JSON.stringify({ document: { document_id: 'testDoc' } }) } } }),
  ]);
  assert.equal(await docs.create(app, '', '草稿'), 'https://www.feishu.cn/docx/testDoc');
  assert.deepEqual(authorizations, [app]);
  assert.equal(calls[0].body.parent_position, 'my_library');
  assert.deepEqual(calls.map(({ url, method }) => [url, method]), [
    [`${api}/documents`, 'POST'], [`${api}/async_tasks/task_1`, 'GET'],
  ]);
});

test('failed status reads leave a write unconfirmed, even if the read is unauthorized', async () => {
  const { docs, calls } = fixture([ok({ task: { task_id: 'task_1', status: 'processing' } }), new Response(null, { status: 401 })]);
  await assert.rejects(docs.create(app, '', '草稿'), error => error.status === 503 && !error.definitelyRejected);
  assert.deepEqual(calls.map(call => call.method), ['POST', 'GET']);
});

test('read returns block anchors and revision; updates retain the base revision and exact command', async () => {
  const content = '<title>专题 &amp; 资料</title><p id="anchor_1">原内容</p>';
  const { docs, calls } = fixture([ok({ document: { content, revision_id: 17, document_id: 'testDoc' } }), ok({}), ok({})]);
  assert.deepEqual(await docs.read(app, 'https://fixture.feishu.cn/wiki/reference'), { title: '专题 & 资料', content, revision: 17, id: 'testDoc' });
  await docs.update(app, link, 17, '<p>替换</p>', 'anchor_1', true);
  await docs.update(app, link, 18, '<p>追加</p>');
  await assert.rejects(docs.update(app, link, 19, '<p>覆盖</p>', undefined, true), error => error.status === 409 && error.definitelyRejected);
  assert.deepEqual(calls, [
    { url: `${api}/documents/reference/fetch`, method: 'POST', body: { format: 'xml', export_option: {
      export_block_id: true, export_style_attrs: false, export_cite_extra_data: false,
    } } },
    { url: `${api}/documents/testDoc`, method: 'PUT', body: { format: 'xml', command: 'block_replace', revision_id: 17, content: '<p>替换</p>', block_id: 'anchor_1' } },
    { url: `${api}/documents/testDoc`, method: 'PUT', body: { format: 'xml', command: 'block_insert_after', revision_id: 18, content: '<p>追加</p>', block_id: '-1' } },
  ]);
});

test('only definite preflight rejections can clear an outstanding create intent', async () => {
  const { docs, calls, authorizations } = fixture([
    new Error('do not expose synthetic-token'), Response.json({ code: 99991672, msg: 'private content' }),
    ok({ result: 'partial_success', document: { url: link } }),
  ]);
  await assert.rejects(docs.read(app, 'https://untrusted.example/docx/testDoc'), error => error.status === 400 && error.definitelyRejected);
  await assert.rejects(docs.update(app, link, 0, '<p>正文</p>'), error => error.status === 503 && error.definitelyRejected);
  assert.deepEqual(authorizations, []);
  await assert.rejects(docs.create(app, '', '草稿'), error => error.status === 503 && !error.definitelyRejected && !error.message.includes('synthetic-token'));
  await assert.rejects(docs.create(app, '', '草稿'), error => error.status === 428 && error.definitelyRejected && !error.message.includes('private content'));
  await assert.rejects(docs.create(app, '', '草稿'), error => error.status === 503 && !error.definitelyRejected);
  assert.equal(calls.length, 3);
});

test('no CLI or tenant credential is consulted when user authorization is missing', async () => {
  const docs = new FeishuDocumentsOpenApi(() => '', { fetch: () => assert.fail('must not call OpenAPI without a user token') });
  await assert.rejects(docs.create(app, '', '草稿'), error => error.status === 428 && error.definitelyRejected);
});
