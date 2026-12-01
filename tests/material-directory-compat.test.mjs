import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApp } from '../server/app.mjs';
import { FeishuDirectories } from '../server/feishu-directories.mjs';
import { publicationCacheKey } from '../server/cloud-publications.mjs';
import { fixture } from './helpers.mjs';

const folder = (name, token) => ({ type: 'folder', name, token });
const transcript = { type: 'docx', name: '测试访谈', token: 'Interview', url: 'https://example.feishu.cn/docx/Interview' };
const app = { profile: 'fixture', appId: 'cli_test', ownerOpenId: 'ou_fixture' };

async function setup(t) {
  const f = fixture();
  const root = { rootName: '行研工作台', folderToken: 'Root' };
  const drive = new Map([['Root', [folder('内部资料', 'Old')]], ['Old', [folder('逐字稿', 'Transcripts')]], ['Transcripts', [transcript]]]);
  const writes = [];
  const run = async (_command, args) => {
    assert.deepEqual(args.slice(0, 2), ['--profile', app.profile]);
    if (args.includes('list')) {
      const token = args[args.indexOf('--folder-token') + 1];
      return { stdout: JSON.stringify({ ok: true, data: { files: drive.get(token) ?? [], has_more: false } }) };
    }
    writes.push(args);
    assert.ok(args.includes('+create-folder'), '没有改名或搬迁操作');
    throw new Error('mock timeout with an unknown folder creation result');
  };
  f.service.cloudOnly = true;
  f.service.binding = { applicationSnapshot: () => app, command: '/fake/lark-cli' };
  f.service.feishuSettings = () => ({ ...root });
  const directories = f.service.directories = new FeishuDirectories(f.store, { run, command: f.service.binding.command });
  const server = createApp(f.service, { publicationRun: run }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await f.close(); });
  const api = (path, options) => fetch(`http://127.0.0.1:${server.address().port}/api${path}`, options);
  const history = async () => (await api('/internal-materials?refresh=true&force=true')).json();
  return { ...f, api, directories, history, drive, writes, root };
}

test('新资料名继续使用旧默认目录及链接，设置和刷新不改动飞书', async t => {
  const f = await setup(t);
  f.store.saveSetting('internal-directory-name', '内部资料');
  f.store.saveSetting('industry-preferences', { dimensions: ['融资'], sources: ['官网', '内部材料', '其他资料'] });
  assert.equal((await (await f.api('/config')).json()).internalDirectoryName, '其他资料');
  assert.deepEqual((await (await f.api('/industry/preferences')).json()).sources, ['官网', '其他资料']);
  const prior = await f.history();
  assert.equal(prior.items[0].internal.directoryName, '内部资料');
  assert.equal(prior.items[0].publication.url, transcript.url);
  assert.equal(await f.directories.materialFolder(app, 'Root', '其他资料'), 'Old');
  const save = await f.api('/internal-materials/settings', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ directoryName: '其他资料' }),
  });
  assert.deepEqual(await save.json(), { directoryName: '其他资料' });
  assert.deepEqual((await f.history()).items, prior.items);
  assert.deepEqual(f.drive.get('Root'), [folder('内部资料', 'Old')]);
  assert.deepEqual(f.writes, []);
});

test('旧缓存与两种目录的历史均可读取，重复链接只显示一次', async t => {
  const f = await setup(t);
  f.store.saveSetting(publicationCacheKey(f.root, app, 'internal', '内部资料'), { items: [{ id: 'cached', internal: {}, publication: { url: transcript.url } }] });
  assert.equal((await (await f.api('/internal-materials')).json()).items[0].id, 'cached');
  f.drive.get('Root').push(folder('其他资料', 'New'));
  f.drive.set('New', [folder('逐字稿', 'NewTranscripts')]);
  f.drive.set('NewTranscripts', [transcript, { ...transcript, token: 'NewInterview', url: 'https://example.feishu.cn/docx/NewInterview' }]);
  assert.equal(await f.directories.materialFolder(app, 'Root', '其他资料'), 'New');
  assert.equal(await f.directories.materialFolder(app, 'Root', '其他资料', undefined, 'Old'), 'Old');
  assert.equal((await f.history()).items.length, 2);
  assert.deepEqual(f.writes, []);
});

test('旧默认目录创建结果不明时，升级后也不创建第二个目录', async t => {
  const f = await setup(t);
  f.drive.set('Root', []);
  await assert.rejects(f.directories.folder(app, 'Root', '内部资料'));
  await assert.rejects(f.directories.materialFolder(app, 'Root', '其他资料'), { code: 'FOLDER_CREATE_UNCONFIRMED' });
  assert.equal(f.writes.length, 1);
  f.drive.set('Root', [folder('内部资料', 'Old')]);
  assert.equal(await f.directories.materialFolder(app, 'Root', '其他资料'), 'Old');
  f.drive.set('Root', []);
  assert.equal(await f.directories.materialFolder(app, 'Root', '其他资料'), 'Old');
  assert.equal(f.writes.length, 1);
});
