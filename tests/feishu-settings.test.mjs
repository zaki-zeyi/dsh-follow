import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../server/store.mjs';
import { fixture } from './helpers.mjs';
import { createApp } from '../server/app.mjs';
import { folderCacheKey } from '../server/feishu-folder.mjs';
import { FeishuDirectories } from '../server/feishu-directories.mjs';
import { DEFAULT_FEISHU_ROOT_NAME, LEGACY_FEISHU_ROOT_NAME } from '../server/product.mjs';

test('PRD1742 飞书根目录默认值、校验、持久化和本机 API', async () => {
  const f = fixture(); const server = createApp(f.service).listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.deepEqual(await (await fetch(`${base}/api/feishu-settings`)).json(), { rootName: '信息追踪平台' });
    for (const body of [{ rootName: ' ' }, { rootName: 'a\nb' }, { rootName: 'a'.repeat(101) }, { rootName: '目录', token: 'not-allowed' }]) {
      assert.equal((await fetch(`${base}/api/feishu-settings`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).status, 400);
    }
    const response = await fetch(`${base}/api/feishu-settings`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rootName: '  行业研究  ' }) });
    assert.deepEqual(await response.json(), { rootName: '行业研究' });
    assert.equal((await (await fetch(`${base}/api/config`)).json()).feishuRoot.rootName, '行业研究');
    const reopened = new Store(f.path); try { assert.equal(reopened.setting('feishu').rootName, '行业研究'); } finally { reopened.close(); }
    const blocked = await fetch(`${base}/api/feishu-settings`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: JSON.stringify({ rootName: '恶意修改' }) });
    assert.equal(blocked.status, 403); assert.equal(f.service.feishuSettings().rootName, '行业研究');
  } finally { server.closeAllConnections(); await new Promise(r => server.close(r)); await f.close(); }
});

test('升级后按应用、账号复用旧默认目录缓存，不改名或重写配置', async () => {
  const f = fixture();
  try {
    const app = { profile: 'legacy-profile', ownerOpenId: 'ou_legacy' };
    const legacy = { rootName: LEGACY_FEISHU_ROOT_NAME, applicationProfile: app.profile, applicationOwnerOpenId: app.ownerOpenId };
    const cache = folderCacheKey(legacy);
    f.store.saveSetting(cache, { owner: 'prior-task' });
    assert.deepEqual(f.service.feishuSettings(app), legacy);
    f.store.saveSetting(cache, { folderToken: 'ExistingRoot' });
    assert.deepEqual(f.service.feishuSettings(app), { ...legacy, folderToken: 'ExistingRoot' });
    assert.equal(f.store.setting('feishu'), null);
    assert.equal(f.service.feishuSettings({ ...app, ownerOpenId: 'ou_other' }).rootName, DEFAULT_FEISHU_ROOT_NAME);
    const folderUrl = 'https://tenant.feishu.cn/drive/folder/SelectedRoot';
    f.service.setFeishuSettings({ rootName: LEGACY_FEISHU_ROOT_NAME, folderUrl });
    assert.deepEqual(f.service.feishuSettings(app), { ...legacy, folderUrl, folderToken: 'SelectedRoot' });
  } finally { await f.close(); }
});

function defaultRootFixture(files) {
  const f = fixture(), calls = [];
  f.service.cloudOnly = true;
  f.service.binding = { async requireBound() { return {}; }, applicationSnapshot: () => ({ mode: 'default' }) };
  f.service.enqueue = () => {};
  f.service.directories = new FeishuDirectories(f.store, { run: async (_command, args) => {
    calls.push(args);
    if (args[1] === 'files') return { stdout: JSON.stringify(files instanceof Error ? { ok: false, code: 'forbidden' } : { ok: true, data: { files, has_more: false } }) };
    assert.equal(args[1], '+create-folder');
    return { stdout: JSON.stringify({ ok: true, data: { token: 'CreatedRoot' } }) };
  }});
  return { ...f, calls };
}

test('未配置名称时保留已存在的旧飞书根目录，即使新名字也存在', async () => {
  const f = defaultRootFixture([
    { name: DEFAULT_FEISHU_ROOT_NAME, type: 'folder', token: 'OtherRoot' },
    { name: LEGACY_FEISHU_ROOT_NAME, type: 'folder', token: 'ExistingRoot' },
  ]);
  try {
    const task = await f.service.createAuthorized({ direction: '复用既有目录' });
    assert.deepEqual(task.feishuRoot, { rootName: LEGACY_FEISHU_ROOT_NAME, folderToken: 'ExistingRoot' });
    assert.deepEqual(f.service.feishuSettings(), task.feishuRoot);
    await f.service.directories.prepare(task);
    await f.service.createAuthorized({ direction: '核对后续复用' });
    assert.deepEqual(f.calls.map(args => args.slice(0, 3)), [['drive', 'files', 'list']]);
    assert.equal(f.store.setting('feishu'), null);
  } finally { await f.close(); }
});

test('没有既有根目录才按新默认名称创建；查询失败不创建，指定链接不查询', async () => {
  const fresh = defaultRootFixture([]);
  try {
    const task = await fresh.service.createAuthorized({ direction: '新建默认目录' });
    assert.equal(task.feishuRoot.rootName, DEFAULT_FEISHU_ROOT_NAME);
    assert.equal(fresh.calls.length, 1);
    await fresh.service.directories.prepare(task);
    assert.equal(task.feishuRoot.folderToken, 'CreatedRoot');
    const creates = fresh.calls.filter(args => args[1] === '+create-folder');
    assert.equal(creates.length, 1);
    assert.equal(creates[0][creates[0].indexOf('--name') + 1], DEFAULT_FEISHU_ROOT_NAME);
  } finally { await fresh.close(); }
  const denied = defaultRootFixture(new Error('no directory permission'));
  try {
    await assert.rejects(denied.service.createAuthorized({ direction: '目录查询失败' }));
    assert.equal(denied.store.list().length, 0);
    assert.deepEqual(denied.calls.map(args => args.slice(0, 3)), [['drive', 'files', 'list']]);
    denied.service.setFeishuSettings({ folderUrl: 'https://tenant.feishu.cn/drive/folder/SelectedRoot' });
    const task = await denied.service.createAuthorized({ direction: '直接使用已选目录' });
    assert.equal(task.feishuRoot.folderToken, 'SelectedRoot');
    assert.equal(denied.calls.length, 1);
  } finally { await denied.close(); }
});

test('已绑定工作台重新发现同名根目录，保留用户目录配置及应用边界', async t => {
  const f = defaultRootFixture([
    { name: LEGACY_FEISHU_ROOT_NAME, type: 'folder', token: 'OtherRoot' },
    { name: '历史研究', type: 'folder', token: 'ExistingRoot' },
  ]);
  const oldAccount = f.service.binding.applicationSnapshot;
  let application = oldAccount();
  f.service.binding.applicationSnapshot = () => application;
  f.service.setFeishuSettings({ rootName: '历史研究' });
  const server = createApp(f.service).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await f.close(); });
  f.service.binding.requireBound = async expected => assert.equal(expected, application);
  const config = `http://127.0.0.1:${server.address().port}/api/config`;
  const initial = await (await fetch(config)).json();
  assert.equal(initial.feishuRoot.folderToken, undefined);
  assert.equal(f.calls.length, 0);
  const resolveConfig = () => fetch(config + '?resolveRootFor=' + encodeURIComponent(initial.documentScope));
  const recovered = await (await resolveConfig()).json();
  assert.equal(recovered.feishuRoot.folderToken, 'ExistingRoot');
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.store.setting('feishu'), { rootName: '历史研究' });
  application = { mode: 'custom', appId: 'another-app', profile: 'another-profile' };
  assert.equal((await resolveConfig()).status, 409);
  assert.equal(f.service.feishuSettings().folderToken, undefined);
  assert.equal(f.calls.length, 1);
});

test('PRD1915 文件夹链接解析、安全校验、持久化与任务目录快照', async () => {
  const f = fixture(); try {
    for (const folderUrl of ['http://a.feishu.cn/drive/folder/token', 'https://evil.example/drive/folder/token', 'https://a.feishu.cn.evil.example/drive/folder/token', 'https://user:password@a.feishu.cn/drive/folder/token', 'https://a.feishu.cn/docx/token', 'https://a.feishu.cn/wiki/token', 'https://a.feishu.cn:8443/drive/folder/token', 'https://a.feishu.cn/drive/folder/a%2fb']) assert.throws(() => f.service.setFeishuSettings({ rootName: '目录', folderUrl }));
    const folderUrl = 'https://tenant.feishu.cn/drive/folder/folderOne123?from=share';
    assert.equal(f.service.setFeishuSettings({ rootName: '直接保存', folderUrl }).folderToken, 'folderOne123');
    const task = f.service.create({ direction: '文件夹固定验收' });
    f.service.setFeishuSettings({ rootName: '另一批', folderUrl: 'https://tenant.feishu.cn/drive/folder/folderTwo456' });
    assert.equal(f.store.get(task.id).feishuRoot.folderToken, 'folderOne123');
    const reopened = new Store(f.path); try { assert.equal(reopened.setting('feishu').folderToken, 'folderTwo456'); } finally { reopened.close(); }
    assert.equal(f.service.setFeishuSettings({ rootName: '未指定', folderUrl: ' ' }).folderToken, undefined);
    assert.throws(() => f.service.setFeishuSettings({ rootName: '伪造', folderToken: 'injected' }));
  } finally { await f.close(); }
});

test('PRD1939 根目录名字与链接二选一，链接模式无需名字且Prompt准确，切回名字清除链接', async () => {
  const f = fixture(); const server = createApp(f.service).listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const folderUrl = 'https://tenant.feishu.cn/drive/folder/linkOnly123';
    const response = await fetch(base+'/api/feishu-settings', { method:'PUT', headers:{'Content-Type':'application/json'}, body:JSON.stringify({folderUrl}) });
    assert.equal(response.status,200);const settings=await response.json();assert.equal(settings.folderToken,'linkOnly123');
    const config=await(await fetch(base+'/api/config')).json();assert.equal(config.feishuTarget,'飞书云盘 / 指定文件夹');
    const task=f.service.create({direction:'仅填写链接验收'});assert.equal(task.feishuRoot.folderToken,'linkOnly123');assert.match(task.prompt,/指定飞书文件夹【https:\/\/tenant.feishu.cn\/drive\/folder\/linkOnly123】/);
    f.service.setFeishuSettings({rootName:'新的名字'});assert.equal(f.service.feishuSettings().folderUrl,undefined);assert.equal(f.service.feishuSettings().folderToken,undefined);
    const next=f.service.create({direction:'切回名字验收'});assert.match(next.prompt,/根目录【新的名字】/);assert.ok(!next.prompt.includes('linkOnly123'));assert.equal(f.store.get(task.id).feishuRoot.folderToken,'linkOnly123');
  } finally { server.closeAllConnections(); await new Promise(r=>server.close(r)); await f.close(); }
});

test('英文默认名只用于全新根目录，首次任务锁定名称后中英文任务复用同一路径', async () => {
  const f = defaultRootFixture([]);
  try {
    const first = await f.service.createAuthorized({ direction: 'English report' }, undefined, { reportLanguage:'en' });
    assert.equal(first.feishuRoot.rootName, 'News Tracker');
    assert.equal(f.service.feishuSettings().rootName, 'News Tracker');
    assert.equal(f.store.setting('feishu'), null);
    await f.service.directories.prepare(first);
    const next = await f.service.createAuthorized({ direction:'切回中文' });
    assert.equal(next.feishuRoot.rootName, 'News Tracker');
    assert.equal(next.feishuRoot.folderToken, 'CreatedRoot');
    const created = f.calls.filter(args => args[1] === '+create-folder');
    assert.deepEqual(created.map(args => args[args.indexOf('--name') + 1]), ['News Tracker']);
    assert.equal(f.service.feishuSettings({ profile:'other', ownerOpenId:'different' }).rootName, DEFAULT_FEISHU_ROOT_NAME);
  } finally { await f.close(); }
});

test('切换语言时复用云盘已有的中英文根目录，无需创建或重命名', async () => {
  for (const name of [LEGACY_FEISHU_ROOT_NAME, DEFAULT_FEISHU_ROOT_NAME, 'News Tracker']) {
    const f = defaultRootFixture([{ name, type:'folder', token:'ExistingRoot' }]);
    try {
      const task = await f.service.createAuthorized({ direction:'Read existing folder' }, undefined,
        { reportLanguage: name === 'News Tracker' ? 'zh' : 'en' });
      assert.deepEqual(task.feishuRoot, { rootName:name, folderToken:'ExistingRoot' });
      await f.service.directories.prepare(task);
      assert.deepEqual(f.calls.map(args => args.slice(0, 3)), [['drive', 'files', 'list']]);
    } finally { await f.close(); }
  }
});

test('飞书设置和配置接口按请求语言返回建议名，查看不会改写设置，保存后不再自动切换', async () => {
  const f = fixture();
  const server = createApp(f.service).listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const call = async (path, language, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/${path}`, {
      headers:{'Content-Type':'application/json', 'X-Workbench-Language':language},
      ...(body && { method:'PUT', body:JSON.stringify(body) }),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  try {
    const [en,zh] = await Promise.all([call('config','en'),call('config','zh')]);
    assert.equal(en.feishuRoot.rootName, 'News Tracker');
    assert.equal(en.feishuRoot.suggested, true);
    assert.equal(zh.feishuRoot.rootName, DEFAULT_FEISHU_ROOT_NAME);
    for (const key of ['documentScope', 'topicScope', 'publicationScope']) assert.equal(en[key], zh[key]);
    assert.equal((await call('feishu-settings','en')).rootName, 'News Tracker');
    assert.equal(f.store.setting('feishu'), null);
    const selected = await call('feishu-settings','en',{folderUrl:'https://example.feishu.cn/drive/folder/Selected'});
    assert.equal(selected.rootName, 'News Tracker');
    assert.equal((await call('config','zh')).feishuRoot.folderToken, 'Selected');
    for (const rootName of ['自定义目录', DEFAULT_FEISHU_ROOT_NAME, LEGACY_FEISHU_ROOT_NAME]) {
      await call('feishu-settings','zh',{rootName});
      assert.deepEqual((await call('config','en')).feishuRoot, {rootName});
    }
  } finally { server.closeAllConnections(); await new Promise(r => server.close(r)); await f.close(); }
});
