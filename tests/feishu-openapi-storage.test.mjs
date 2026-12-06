import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FeishuDirectories } from '../server/feishu-directories.mjs';
import { FeishuOpenApiStorage } from '../server/feishu-openapi-storage.mjs';
import { startRuntime } from '../server/runtime.mjs';
import { mockHost } from './fixtures/fake-native-host.mjs';

const app = { appId: 'cli_fixture', ownerOpenId: 'ou_fixture', profile: 'test-fixture', mode: 'custom' };
const token = 'mock-same-principal';
const success = data => Response.json({ code: 0, data });
function storage(responder) {
  return new FeishuOpenApiStorage(application => {
    assert.equal(application, app);
    return token;
  }, { fetch(url, options) {
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    return responder(new URL(url), options);
  } });
}

test('runtime opts in to one transport for directories, queued saves and digest', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'feishu-openapi-runtime-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const calls = [];
  const documents = storage((url, { method, body }) => {
    calls.push([method, url.pathname]);
    if (url.pathname.endsWith('/drive/v1/files')) return success({ files: [] });
    if (url.pathname.endsWith('/docs_ai/v1/documents')) {
      assert.equal(JSON.parse(body).parent_token, 'folderFixture');
      return success({ document: { url: 'https://fixture.feishu.cn/docx/docFixture' } });
    }
    assert.fail(`Unexpected request: ${url.pathname}`);
  });
  const binding = { applicationSnapshot: () => app, close() {} };
  const options = { env: { RESEARCH_MODE: 'native' }, dataDir, port: 0, host: mockHost(), binding };
  await assert.rejects(startRuntime({ ...options, openApiStorage: documents, queuedDocuments: {} }), /OpenAPI/);
  const runtime = await startRuntime({ ...options, openApiStorage: documents });
  try {
    assert.equal(runtime.service.queuedSaves.documents, documents);
    assert.equal(runtime.service.queuedSaves.scopedIndexWrites, true);
    assert.equal(runtime.service.topicDigest.documents, documents);
    assert.deepEqual(await runtime.service.directories.list(app, ''), []);
    assert.equal(await documents.create(app, 'folderFixture', '只作验收'), 'https://fixture.feishu.cn/docx/docFixture');
    assert.deepEqual(calls, [['GET', '/open-apis/drive/v1/files'], ['POST', '/open-apis/docs_ai/v1/documents']]);
  } finally { await runtime.close(); }
});

test('first company save imports using the same OpenAPI account and resolves known index URLs', async t => {
  const { Store } = await import('../server/store.mjs');
  const db = new Store(':memory:');
  t.after(() => db.close());
  const calls = [];
  const documents = storage((url, { body }) => {
    calls.push(url.pathname);
    if (url.pathname.endsWith('/drive/v1/files')) {
      const parent = url.searchParams.get('folder_token');
      const files = parent === 'rootFixture' ? [{ type: 'folder', name: '全量信息', token: 'companyFixture' }] :
        [{ type: 'docx', name: '公司索引', token: 'indexFixture' }];
      return success({ files, has_more: false });
    }
    if (url.pathname.endsWith('/metas/batch_query')) {
      assert.deepEqual(JSON.parse(body).request_docs, [{ doc_token: 'indexFixture', doc_type: 'docx' }]);
      return success({ metas: [{ doc_type: 'docx', doc_token: 'indexFixture', title: '公司索引', url: 'https://fixture.feishu.cn/docx/indexFixture' }] });
    }
    assert.equal(url.pathname, '/open-apis/docs_ai/v1/documents/indexFixture/fetch');
    assert.equal(JSON.parse(body).format, 'markdown');
    return success({ document: { content: '{"companies":[]}' } });
  });
  const directories = new FeishuDirectories(db, { storage: documents, run: () => assert.fail('must not invoke CLI') });
  const task = { id: 'fixture-task', feishuApp: app, feishuRoot: { folderToken: 'rootFixture', rootName: '合成根目录' }, industry: {} };
  await directories.resolve(task, new AbortController().signal);
  assert.equal(task.industryLibrary.manifestUrl, 'https://fixture.feishu.cn/docx/indexFixture');
  assert.deepEqual(calls, ['/open-apis/drive/v1/files', '/open-apis/drive/v1/files',
    '/open-apis/drive/v1/metas/batch_query', '/open-apis/docs_ai/v1/documents/indexFixture/fetch']);
});

test('unresolved shortcuts never become proof that a directory is absent', async () => {
  const documents = storage(() => success({ files: [{ type: 'shortcut', token: 'unknown', name: '待确定目录' }], has_more: false }));
  const dirs = new FeishuDirectories(null, { drive: documents.drive });
  await assert.rejects(dirs.list(app, 'parent'), { code: 'FOLDER_LIST_INCOMPLETE' });
});
