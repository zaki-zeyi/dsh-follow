import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analysisKey, refreshAnalysisLibrary } from '../server/analysis.mjs';
import { cloudPublications, publicationCacheKey } from '../server/cloud-publications.mjs';
import { FeishuOpenApiStorage } from '../server/feishu-openapi-storage.mjs';

const app = { appId: 'cli_report_fixture', ownerOpenId: 'ou_report_fixture', profile: 'report-fixture' };
const root = { folderToken: 'RootFixture', rootName: '行研工作台' };
const docUrl = token => `https://fixture.feishu.cn/docx/${token}`;
const folder = (name, token) => ({ type: 'folder', name, token });
const doc = (name, token) => ({ type: 'docx', name, token, modified_time: '1793934000' });
const success = data => Response.json({ code: 0, data });
const noCli = () => assert.fail('must not invoke Lark CLI');

function memoryStore() {
  const data = new Map();
  return { setting: key => data.get(key), saveSetting: (key, value) => (data.set(key, value), value), list: () => [] };
}

function transport(respond) {
  const calls = [];
  const storage = new FeishuOpenApiStorage(application => {
    assert.equal(application, app);
    return 'fixture-user-token';
  }, { fetch(raw, { method, headers, body }) {
    const url = new URL(raw);
    assert.equal(url.origin, 'https://open.feishu.cn');
    assert.equal(headers.Authorization, 'Bearer fixture-user-token');
    assert.ok(method === 'GET' || method === 'POST');
    calls.push(url.pathname);
    return respond(url, body && JSON.parse(body));
  } });
  return { calls, storage };
}

const listPath = '/open-apis/drive/v1/files';
const metadataPath = '/open-apis/drive/v1/metas/batch_query';
const fetchPath = token => `/open-apis/docs_ai/v1/documents/${token}/fetch`;

function metadata({ request_docs, with_url }, token) {
  assert.equal(with_url, true);
  assert.deepEqual(request_docs, [{ doc_token: token, doc_type: 'docx' }]);
  return success({ metas: [{ doc_token: token, doc_type: 'docx', title: '合成文档', url: docUrl(token) }] });
}

const publicationService = store => ({ store, cloudOnly: true, feishuSettings: () => root, binding: { applicationSnapshot: () => app } });

test('OpenAPI publication refresh paginates legacy and nested folders and resolves missing links without reading content', async () => {
  const store = memoryStore(), service = publicationService(store), visited = [];
  const pages = {
    RootFixture: { files: [folder('日报', 'FlatDaily'), folder('公司追踪', 'Tracking')], has_more: false },
    Tracking: { files: [folder('日报', 'NestedDaily')], has_more: false },
    FlatDaily: { files: [doc('历史日报', 'FirstReport')], has_more: false },
    NestedDaily: { files: [], has_more: true, next_page_token: 'next' },
    next: { files: [{ ...doc('新版日报', 'SecondReport'), url: docUrl('SecondReport') }], has_more: false },
  };
  const { storage, calls } = transport((url, body) => {
    if (url.pathname === metadataPath) return metadata(body, 'FirstReport');
    assert.equal(url.pathname, listPath);
    const parent = url.searchParams.get('folder_token'), cursor = url.searchParams.get('page_token');
    visited.push([parent, cursor]);
    return success(pages[cursor ?? parent]);
  });
  const synced = await cloudPublications(service, 'daily', { refresh: true, run: noCli, storage });
  assert.deepEqual(synced.items.map(item => [item.direction, item.publication.url, item.remoteOnly]), [
    ['历史日报', docUrl('FirstReport'), true], ['新版日报', docUrl('SecondReport'), true],
  ]);
  assert.equal(calls.filter(path => path === metadataPath).length, 1);
  assert.deepEqual(visited, [['RootFixture', null], ['Tracking', null], ['FlatDaily', null], ['NestedDaily', null], ['NestedDaily', 'next']]);
  const count = calls.length;
  assert.deepEqual(await cloudPublications(service, 'daily', { run: noCli, storage }), synced);
  assert.equal(calls.length, count);
});

test('OpenAPI publication refresh rejects mismatched metadata without replacing the cache or falling back', async () => {
  const store = memoryStore(), service = publicationService(store);
  const key = publicationCacheKey(root, app, 'weekly'), cached = { items: [], syncedAt: 'kept' };
  store.saveSetting(key, cached);
  const { storage, calls } = transport((url) => {
    if (url.pathname === metadataPath) return success({ metas: [{ doc_token: 'Foreign', doc_type: 'docx', title: '错误文档', url: docUrl('Foreign') }] });
    assert.equal(url.pathname, listPath);
    return success({ files: url.searchParams.get('folder_token') === root.folderToken ? [folder('周报', 'Weekly')] : [doc('历史周报', 'WeeklyReport')], has_more: false });
  });
  await assert.rejects(cloudPublications(service, 'weekly', { refresh: true, run: noCli, storage }), { code: 'LIBRARY_READ_FAILED' });
  assert.deepEqual(calls, [listPath, listPath, metadataPath]);
  assert.equal(store.setting(key), cached);
});

test('OpenAPI publication refresh rejects a truncated Drive listing without writing a partial history', async () => {
  const store = memoryStore(), service = publicationService(store);
  const storage = {
    files(application, token) {
      assert.equal(application, app);
      assert.equal(token, root.folderToken);
      return Array.from({ length: 1001 }, (_, i) => folder('日报', `Daily${i}`));
    },
    drive: { metadata: () => assert.fail('truncated listings must not resolve metadata') },
  };
  await assert.rejects(cloudPublications(service, 'daily', { refresh: true, run: noCli, storage }), { code: 'LIBRARY_TOO_LARGE' });
  assert.equal(store.setting(publicationCacheKey(root, app, 'daily')), undefined);
});

const report = { title: '报告', url: docUrl('AnalysisReport'), companies: ['甲公司', '乙公司'], dimensions: ['技术路线'], insufficient: [], updatedAt: '2026-11-04T00:00:00.000Z' };

test('OpenAPI analysis discovers an index with metadata, then fetches the known URL without listing', async () => {
  const store = memoryStore(), token = 'AnalysisIndex';
  const listings = {
    RootFixture: [folder('公司追踪', 'Tracking')], Tracking: [folder('友商分析', 'Analysis')],
    Analysis: [doc('分析报告索引.docx', token)],
  };
  const { storage, calls } = transport((url, body) => {
    if (url.pathname === listPath) return success({ files: listings[url.searchParams.get('folder_token')], has_more: false });
    if (url.pathname === metadataPath) return metadata(body, token);
    assert.equal(url.pathname, fetchPath(token));
    assert.equal(body.format, 'markdown');
    return success({ document: { content: `\`\`\`json\n${JSON.stringify({ reports: [report] })}\n\`\`\`` } });
  });
  const first = await refreshAnalysisLibrary(store, root, app, noCli, { storage });
  assert.equal(first.rootFolderToken, root.folderToken);
  assert.equal(first.folderToken, 'Analysis');
  assert.equal(first.manifestUrl, docUrl(token));
  assert.deepEqual(first.reports, [report]);
  assert.deepEqual(calls, [listPath, listPath, listPath, metadataPath, fetchPath(token)]);
  calls.length = 0;
  const readOnlyStorage = { read: storage.read.bind(storage) };
  assert.deepEqual((await refreshAnalysisLibrary(store, root, app, noCli, { storage: readOnlyStorage })).reports, [report]);
  assert.deepEqual(calls, [fetchPath(token)]);
});

test('OpenAPI analysis preserves cached reports when a known index is unreadable or its metadata fails validation', async () => {
  const store = memoryStore(), key = analysisKey(root, app);
  const existing = { rootFolderToken: root.folderToken, folderToken: 'Analysis', manifestUrl: docUrl('AnalysisIndex'), reports: [report] };
  store.saveSetting(key, existing);
  const { storage, calls } = transport((url, body) => {
    assert.equal(url.pathname, fetchPath('AnalysisIndex'));
    assert.equal(body.format, 'markdown');
    return calls.length === 1 ? Response.json({}, { status: 403 }) : success({ document: { content: '{"reports":[{"title":"incomplete"}]}' } });
  });
  await assert.rejects(refreshAnalysisLibrary(store, root, app, noCli, { storage }), { status: 428, code: 'FEISHU_AUTH_REQUIRED' });
  await assert.rejects(refreshAnalysisLibrary(store, root, app, noCli, { storage }), { code: 'LIBRARY_INVALID_SCHEMA' });
  assert.deepEqual(calls, [fetchPath('AnalysisIndex'), fetchPath('AnalysisIndex')]);
  assert.equal(store.setting(key), existing);
});

test('injected report reads fail explicitly for unavailable capabilities and a missing analysis index', async () => {
  const store = memoryStore();
  await assert.rejects(cloudPublications(publicationService(store), 'daily', { refresh: true, run: noCli, storage: null }), { code: 'FOLDER_STORAGE_REQUIRED' });
  await assert.rejects(refreshAnalysisLibrary(store, root, app, noCli, { storage: {} }), { code: 'FOLDER_STORAGE_REQUIRED' });
  const { storage, calls } = transport((url) => {
    assert.equal(url.pathname, listPath);
    return success({ files: url.searchParams.get('folder_token') === root.folderToken ? [folder('友商分析', 'Analysis')] : [], has_more: false });
  });
  await assert.rejects(refreshAnalysisLibrary(store, root, app, noCli, { storage }), { code: 'ANALYSIS_INDEX_NOT_FOUND' });
  assert.deepEqual(calls, [listPath, listPath]);
  const key = analysisKey(root, app);
  assert.equal(store.setting(key), undefined);
  const unsupported = { folderToken: 'Analysis', manifestUrl: 'https://fixture.feishu.cn/doc/Legacy', reports: [report] };
  store.saveSetting(key, unsupported);
  await assert.rejects(refreshAnalysisLibrary(store, root, app, noCli, { storage }), { code: 'ANALYSIS_INDEX_UNSUPPORTED' });
  assert.deepEqual(calls, [listPath, listPath], 'unsupported known index does not trigger rediscovery');
  assert.equal(store.setting(key), unsupported);
});
