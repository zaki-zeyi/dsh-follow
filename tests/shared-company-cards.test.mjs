import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApp } from '../server/app.mjs';
import { documentResourceKey } from '../server/document-deletion-state.mjs';
import { libraryKey, libraryNamespaceKey, sharedCompanyCards } from '../server/industry.mjs';
import { fixture } from './helpers.mjs';

const url = token => `https://example.feishu.cn/docx/${token}`;
const folder = token => ({ rootName: 'Same label', folderUrl: `https://example.feishu.cn/drive/folder/${token}` });

test('shared cards are read-only local document metadata for the selected root and application', async t => {
  const f = fixture();
  const unexpected = t.mock.fn(() => { throw new Error('Unexpected cloud, authorization or task read'); });
  let application = { profile: 'selected', appId: 'cli_selected', ownerOpenId: 'ou_private' };
  f.service.binding = { applicationSnapshot: () => application, requireBound: unexpected, json: unexpected };
  const firstRoot = f.service.setFeishuSettings(folder('First'));
  const otherApp = { ...application, appId: 'cli_other' };
  const first = { name: '第一家公司', url: url('FirstCompany') };
  const pending = { name: 'Pending deletion', url: 'https://example.larksuite.com/wiki/Pending' };
  const removed = { name: 'Deleted', url: url('Gone') };
  const second = { name: '第二家公司', url: url('SecondCompany') };
  const third = { name: 'Other application', url: url('ThirdCompany') };
  const cached = { manifestUrl: url('Manifest'), folderToken: 'PrivateFolder', syncedAt: 'private timestamp', companies: [
    { ...first, name: ` ${first.name} `, url: first.url + '?openId=private#session', taskId: 'private-task', dimensions: ['private dimension'], privateField: { secret: true } },
    removed, pending, null, {}, { name: '   ', url: url('NoName') }, { name: 'Missing URL' },
    { name: 'Non-document', url: folder('Private').folderUrl }, { name: 'Unsafe', url: 'javascript:alert(1)' },
    { name: 'Lookalike', url: 'https://feishu.cn.example.com/docx/NonCompany' }, { name: 'Shared index', url: url('Manifest') },
    { name: 'Duplicate link', url: first.url },
  ] };
  f.store.saveSetting(libraryKey(firstRoot, application), cached);
  f.store.saveSetting(libraryKey(folder('Second'), application), { companies: [second] });
  f.store.saveSetting(libraryKey(firstRoot, otherApp), { companies: [third] });
  for (const [card, status] of [[removed, 'deleted'], [pending, 'pending']]) {
    f.store.saveSetting(documentResourceKey(firstRoot, application, card.url), `test-deletion-${status}`);
    f.store.saveSetting(`test-deletion-${status}`, { status, privateId: 'secret' });
  }
  f.store.save({ id: 'private-task', createdAt: new Date().toISOString(), publication: { url: url('TaskOnly') } });
  t.mock.method(f.store, 'list', unexpected);
  t.mock.method(f.store, 'get', unexpected);
  const server = createApp(f.service, { libraryRun: unexpected, libraryImportRun: unexpected, publicationRun: unexpected }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await f.close(); });
  const endpoint = `http://127.0.0.1:${server.address().port}/api/industry/shared-company-cards`;
  const read = async (companies, query = '') => {
    const response = await fetch(endpoint + query);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { companies });
  };
  await read([first, pending]);
  await read([first, pending], '?refresh=true&force=true&includeTasks=true&root=Second&appId=cli_other');
  for (const method of ['POST', 'PUT', 'DELETE']) assert.equal((await fetch(endpoint, { method })).status, 404);
  assert.deepEqual(f.store.setting(libraryKey(firstRoot, application)), cached);
  f.service.setFeishuSettings(folder('Second'));
  await read([second]);
  application = otherApp;
  await read([]);
  f.service.setFeishuSettings(folder('First'));
  await read([third]);
  assert.equal(unexpected.mock.callCount(), 0);
});

test('legacy shared cards require a matching root stamp, never task-based migration', () => {
  const root = { ...folder('RootA'), folderToken: 'RootA' }, app = { profile: 'selected' };
  const entry = { name: 'Legacy', url: url('Legacy') };
  const cache = { companies: [entry] };
  // The shared reader has only point reads: no writes, task reads or iteration.
  const records = new Map([[libraryNamespaceKey(root, app), cache]]);
  const store = { setting: key => records.get(key) };
  assert.deepEqual(sharedCompanyCards(store, root, app), { companies: [] });
  cache.rootFolderToken = 'OtherRoot';
  assert.deepEqual(sharedCompanyCards(store, root, app), { companies: [] });
  const unresolved = { rootName: root.rootName };
  assert.deepEqual(sharedCompanyCards(store, unresolved, app), { companies: [] });
  cache.rootFolderToken = root.folderToken;
  assert.deepEqual(sharedCompanyCards(store, unresolved, app), { companies: [] });
  assert.deepEqual(sharedCompanyCards(store, root, app), { companies: [entry] });
  assert.equal(records.has(libraryKey(root, app)), false);
  records.set(libraryKey(root, app), { companies: [] });
  assert.deepEqual(sharedCompanyCards(store, root, app), { companies: [] });
});
