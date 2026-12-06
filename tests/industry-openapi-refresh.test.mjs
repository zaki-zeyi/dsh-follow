import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FeishuOpenApiStorage } from '../server/feishu-openapi-storage.mjs';
import { importLibrary, libraryKey, refreshLibrary } from '../server/industry.mjs';
import { LibraryRefreshError } from '../server/library-errors.mjs';
import { Store } from '../server/store.mjs';

const root = { rootName: '合成根目录', folderToken: 'rootFixture' };
const app = { appId: 'cli_fixture', ownerOpenId: 'ou_fixture', profile: 'test-fixture' };
const folderToken = 'libraryFixture';
const docUrl = token => `https://fixture.feishu.cn/docx/${token}`;
const manifestUrl = docUrl('indexFixture');
const docsPath = '/open-apis/docs_ai/v1/documents/indexFixture/fetch';
const drivePath = '/open-apis/drive/v1/files';
const company = (name, token, extra = {}) => ({ name, url: docUrl(token), dimensions: ['技术路线'], added: 1, conflicts: 0, updatedAt: '2026-11-02T12:00:00.000Z', ...extra });
const success = data => Response.json({ code: 0, data });
const manifest = companies => success({ document: { content: JSON.stringify({ companies }) } });
const file = (name, token, type = 'docx', url) => ({ name, token, type, ...(url ? { url } : {}) });
const listing = (...files) => success({ files, has_more: false });

function fixture(t, responder) {
  const store = new Store(':memory:'), key = libraryKey(root, app), calls = [];
  t.after(() => store.close());
  const run = t.mock.fn(() => assert.fail('OpenAPI library must not invoke the CLI'));
  t.after(() => assert.equal(run.mock.callCount(), 0));
  const storage = new FeishuOpenApiStorage(application => {
    assert.equal(application, app);
    return 'mock-user-grant';
  }, { fetch(url, request) {
    calls.push(new URL(url).pathname);
    assert.equal(request.headers.Authorization, 'Bearer mock-user-grant');
    return responder(new URL(url), request);
  } });
  return { store, key, calls, storage, run };
}

function seed({ store, key }, companies) {
  return store.saveSetting(key, { rootFolderToken: root.folderToken, folderToken, manifestUrl, companies, syncedAt: '2026-11-01T12:00:00.000Z' });
}

test('known company refresh reads only the OpenAPI markdown index and preserves the existing merge', async t => {
  const taskId = '3a334da2-2941-4d8b-8339-2ed591c13109';
  const local = company('较新本地公司', 'newerFixture', { added: 9, taskId });
  const fresh = company('索引新增公司', 'freshFixture');
  const inFlight = company('并发交付公司', 'inFlightFixture');
  const f = fixture(t, (url, request) => {
    assert.equal(url.pathname, docsPath);
    assert.equal(request.method, 'POST');
    assert.equal(JSON.parse(request.body).format, 'markdown');
    const latest = f.store.setting(f.key);
    f.store.saveSetting(f.key, { ...latest, companies: [...latest.companies, inFlight] });
    return manifest([{ ...local, updatedAt: '2026-11-01T12:00:00Z', added: 2 }, fresh]);
  });
  const before = seed(f, [local, company('远端已移除公司', 'staleFixture')]);

  const result = await refreshLibrary(f.store, root, app, f.run, { command: '/unused/lark-cli', storage: f.storage });
  assert.deepEqual(f.calls, [docsPath]);
  assert.deepEqual(result.companies, [local, { ...fresh, taskId: undefined }, inFlight]);
  assert.equal(result.manifestUrl, manifestUrl);
  assert.notEqual(result.syncedAt, before.syncedAt);
});

test('refresh without a known index discovers and reads the index through the same OpenAPI storage', async t => {
  const imported = company('导入公司', 'companyFixture');
  const f = fixture(t, (url, request) => {
    if (url.pathname === drivePath) {
      const parent = url.searchParams.get('folder_token');
      if (parent === root.folderToken) return listing(file('全量信息', folderToken, 'folder'));
      assert.equal(parent, folderToken);
      return listing(file('公司索引', 'indexFixture'));
    }
    if (url.pathname.endsWith('/metas/batch_query')) {
      assert.deepEqual(JSON.parse(request.body).request_docs, [{ doc_token: 'indexFixture', doc_type: 'docx' }]);
      return success({ metas: [{ doc_token: 'indexFixture', doc_type: 'docx', title: '公司索引', url: manifestUrl }] });
    }
    assert.equal(url.pathname, docsPath);
    return manifest([imported]);
  });
  const result = await refreshLibrary(f.store, root, app, f.run, { storage: f.storage });
  assert.equal(result.status, 'completed');
  assert.equal(result.indexFound, true);
  assert.equal(result.manifestUrl, manifestUrl);
  assert.deepEqual(result.companies, [imported]);
  assert.deepEqual(f.calls, [drivePath, drivePath, '/open-apis/drive/v1/metas/batch_query', docsPath]);
});

test('OpenAPI refresh and import fail closed on ambiguous reads without scanning Drive or running CLI', async t => {
  for (const [name, reply, code] of [
    ['HTTP not found', () => new Response(null, { status: 404 }), 'LIBRARY_READ_FAILED'],
    ['unclassified remote deletion code', () => Response.json({ code: 3380003, msg: 'Document page has been deleted' }), 'LIBRARY_READ_FAILED'],
    ['auth failure', () => new Response(null, { status: 401 }), 'FEISHU_AUTH_REQUIRED'],
    ['network failure', () => { throw new Error('mock-secret'); }, 'LIBRARY_READ_FAILED'],
    ['invalid index', () => success({ document: { content: 'not an index' } }), 'LIBRARY_INVALID_JSON'],
  ]) {
    await t.test(name, async t => {
      const f = fixture(t, () => reply());
      const before = seed(f, [company('本地公司', 'existingFixture')]);
      for (const read of [refreshLibrary, importLibrary]) {
        await assert.rejects(read(f.store, root, app, f.run, { storage: f.storage }), error =>
          error.code === code && !/mock-secret|CLI/.test(error.message));
        assert.deepEqual(f.store.setting(f.key), before);
      }
      assert.deepEqual(f.calls, [docsPath, docsPath]);
    });
  }
});

test('only a typed confirmed deletion permits rediscovery, using the original company folder and storage', async t => {
  const f = fixture(t, () => assert.fail('direct document reads are mocked in this test'));
  const before = seed(f, [company('本地公司', 'existingFixture')]);
  const replacement = docUrl('replacementFixture'), imported = company('替代索引公司', 'replacementCompanyFixture');
  const storage = {
    files: t.mock.fn(async (application, parent) => {
      assert.equal(application, app);
      if (parent === root.folderToken) return [file('全量信息', 'alternativeFolder', 'folder'), file('全量信息库', folderToken, 'folder')];
      assert.equal(parent, folderToken);
      return [file('公司索引', 'replacementFixture', 'docx', replacement)];
    }),
    async read(application, url, format) {
      assert.equal(application, app);
      assert.equal(format, 'markdown');
      if (url === manifestUrl) throw readError;
      assert.equal(url, replacement);
      return { content: JSON.stringify({ companies: [imported] }) };
    },
  };
  const read = () => refreshLibrary(f.store, root, app, f.run, { storage });
  let readError = Object.assign(new Error('mock-secret: Document page has been deleted'), { code: 'LIBRARY_DOCUMENT_DELETED', status: 404 });
  await assert.rejects(read(), { code: 'LIBRARY_READ_FAILED' });
  assert.equal(storage.files.mock.callCount(), 0);
  assert.deepEqual(f.store.setting(f.key), before);

  readError = new LibraryRefreshError('LIBRARY_DOCUMENT_DELETED', 'confirmed');
  const result = await read();
  assert.equal(result.manifestUrl, replacement);
  assert.equal(result.folderToken, folderToken);
  assert.deepEqual(result.companies, [imported]);
  assert.deepEqual(storage.files.mock.calls.map(call => call.arguments[1]), [root.folderToken, folderToken]);
});
