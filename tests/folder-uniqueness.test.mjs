import { handoffContext } from '../server/agent-handoff.mjs';
import { topicTask } from '../server/topics.mjs';
import { digestArchiveFolders } from '../server/topic-digest-archive.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { Store } from '../server/store.mjs';
import { FeishuDirectories } from '../server/feishu-directories.mjs';
import { CloudWrites } from '../server/cloud-writes.mjs';
import { analysisKey, refreshAnalysisLibrary } from '../server/analysis.mjs';
import { importLibrary, library, libraryKey } from '../server/industry.mjs';
import { cloudPrompt } from '../server/cloud-research.mjs';
import { startRuntime } from './fixtures/legacy-runtime.mjs';
import { mockHost } from './fixtures/fake-native-host.mjs';
import { briefingTask, briefingKey } from '../server/briefings.mjs';
import { folderCacheKey } from '../server/feishu-folder.mjs';
import { until } from './helpers.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const folder = (name, token) => ({ name, token, type: 'folder' });
const document = (name, token) => ({ name, token, type: 'docx', url: `https://tenant.feishu.cn/docx/${token}` });
const app = { profile: 'selected', appId: 'cli_selected' };
const root = () => ({ rootName: '行研工作台', folderToken: 'Root' });
const task = extra => ({ id: 'task1', terminalId: 'terminal1', status: 'running', feishuRoot: root(), feishuApp: app, ...extra });
function fixture(files = {}) {
  const dir = mkdtempSync(resolve(tmpdir(), 'unique-folders-')), store = new Store(resolve(dir, 'data.sqlite'));
  const calls = [], pages = new Map(Object.entries(files)); let created = 0;
  const run = async (command, args) => {
    assert.equal(command, '/mock/lark-cli');
    assert.equal(args[0], '--profile'); calls.push(args);
    if (args.includes('list')) {
      const parent = args[args.indexOf('--folder-token') + 1];
      const page = args.includes('--page-token') ? ':' + args[args.indexOf('--page-token') + 1] : '';
      const value = pages.get(parent + page) ?? [];
      if (value instanceof Error) throw value;
      return { stdout: JSON.stringify({ ok: true, data: Array.isArray(value) ? { files: value, has_more: false } : value }) };
    }
    if (args.includes('+create-folder')) {
      const parent = args.includes('--folder-token') ? args[args.indexOf('--folder-token') + 1] : '';
      const name = args[args.indexOf('--name') + 1], token = 'Created' + ++created;
      pages.set(parent, [...(pages.get(parent) ?? []), folder(name, token)]); pages.set(token, []);
      return { stdout: JSON.stringify({ ok: true, data: { folder_token: token } }) };
    }
    if (args.includes('+fetch')) return { stdout: JSON.stringify({ ok: true, data: { document: { content: '{"companies":[]}' } } }) };
    throw Error('Unexpected CLI operation');
  };
  const directories = new FeishuDirectories(store, { run, command: '/mock/lark-cli' });
  return { store, dir, run, calls, pages, directories, creates: () => calls.filter(a => a.includes('+create-folder')), close() { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('无本机缓存时复用别人创建的同名日报、周报与友商目录，索引也复用', async () => {
  const f = fixture({ Root: [folder('全量信息库', 'Library'), folder('日报', 'Daily'), folder('周报', 'Weekly'), folder('友商分析', 'Analysis')], Analysis: [document('分析报告索引', 'AnalysisIndex')] });
  try {
    for (const kind of ['daily', 'weekly']) {
      const t = task({ briefing: { kind } }); await f.directories.prepare(t);
      assert.equal(t.briefingLibrary.folderToken, kind === 'daily' ? 'Daily' : 'Weekly');
    }
    const t = task({ analysis: {} }); await f.directories.prepare(t);
    assert.equal(t.analysisIndex.folderToken, 'Analysis'); assert.match(t.analysisIndex.manifestUrl, /AnalysisIndex$/);
    assert.equal(f.creates().length, 0);
  } finally { f.close(); }
});

test('默认根目录已存在时先查再复用，不因本机第一次运行而重建', async () => {
  const f = fixture({ '': [folder('行研工作台', 'ExistingRoot')] });
  try {
    const t = task({ feishuRoot: { rootName: '行研工作台' } }); await f.directories.prepare(t);
    assert.equal(t.feishuRoot.folderToken, 'ExistingRoot'); assert.equal(f.creates().length, 0);
  } finally { f.close(); }
});

test('升级前已证明所属根目录的token继续复用，不强制要求新增目录读取权限', async () => {
  const f = fixture({ Root: new Error('permission denied') });
  const t = task({ briefing: { kind: 'daily' } });
  try {
    f.store.saveSetting(libraryKey(root(), app), { rootFolderToken: 'Root', folderToken: 'Library', manifestUrl: 'https://tenant.feishu.cn/docx/Index', companies: [] });
    f.store.saveSetting(briefingKey(t), { rootFolderToken: 'Root', folderToken: 'Daily' });
    await f.directories.prepare(t); assert.equal(t.briefingLibrary.folderToken, 'Daily'); assert.equal(f.calls.length, 0);
  } finally { f.close(); }
});

test('旧版本根目录创建未确认的记录不会因升级而再次创建', async () => {
  const f = fixture();
  const t = task({ feishuRoot: { rootName: '行研工作台' } });
  try {
    f.store.saveSetting(folderCacheKey(t.feishuRoot), { owner: 'old-task' });
    await assert.rejects(f.directories.prepare(t), e => e.code === 'FOLDER_CREATE_UNCONFIRMED');
    assert.equal(f.creates().length, 0);
  } finally { f.close(); }
});

test('跨应用并发首次保存只创建一个缺失子目录，重启解析器后仍复用', async () => {
  const f = fixture({ Root: [folder('全量信息库', 'Library')] });
  try {
    const a = task({ briefing: { kind: 'daily' } });
    const b = task({ briefing: { kind: 'daily' }, feishuApp: { profile: 'another', appId: 'cli_another' } });
    await Promise.all([f.directories.prepare(a), f.directories.prepare(b)]);
    assert.equal(a.briefingLibrary.folderToken, b.briefingLibrary.folderToken);
    assert.deepEqual(f.creates().map(a => a[a.indexOf('--name') + 1]), ['公司追踪', '日报']);
    const restarted = new FeishuDirectories(f.store, { command: '/mock/lark-cli', run: f.run });
    await restarted.prepare(task({ briefing: { kind: 'daily' } })); assert.equal(f.creates().length, 2);
  } finally { f.close(); }
});

test('第二台机器没有目录缓存，仍根据云端实际父目录复用，不复制文件夹', async () => {
  const a = fixture({ Root: [folder('全量信息库', 'Library')] }), b = fixture();
  try {
    await a.directories.prepare(task({ briefing: { kind: 'daily' } }));
    for (const [k, v] of a.pages) b.pages.set(k, v);
    const t = task({ briefing: { kind: 'daily' } }); await b.directories.prepare(t);
    assert.equal(t.briefingLibrary.folderToken, 'Created2'); assert.equal(b.creates().length, 0);
  } finally { a.close(); b.close(); }
});

test('读取全部分页后才判定不存在；同名普通文档不算文件夹', async () => {
  const f = fixture({ Root: { files: [document('日报', 'NotFolder')], has_more: true, next_page_token: 'page2' }, 'Root:page2': [folder('日报', 'Daily'), folder('全量信息库', 'Library')] });
  try {
    const t = task({ briefing: { kind: 'daily' } }); await f.directories.prepare(t);
    assert.equal(t.briefingLibrary.folderToken, 'Daily'); assert.equal(f.creates().length, 0);
    assert.ok(f.calls.some(a => a.includes('--page-token')));
  } finally { f.close(); }
});

test('历史两个同名日报目录稳定复用同一个，不新建、不删除', async () => {
  const f = fixture({ Root: [folder('全量信息库', 'Library'), folder('日报', 'A'), folder('日报', 'B')] });
  try {
    const t = task({ briefing: { kind: 'daily' } });
    await f.directories.prepare(t);
    assert.equal(t.briefingLibrary.folderToken, 'A');
    f.pages.get('Root').reverse();
    await f.directories.prepare(task({ briefing: { kind: 'daily' } }));
    assert.equal(f.creates().length, 0); assert.ok(f.calls.every(a => a.includes('list')));
  } finally { f.close(); }
});

for (const [name, listing] of [
  ['权限或网络错误', Object.assign(new Error('permission denied'), { code: 'EACCES' })],
  ['has_more却缺少分页游标', { files: [], has_more: true }],
  ['超过分页读取上限', { files: [], has_more: true, next_page_token: 'again' }],
  ['响应缺少files', { has_more: false }],
]) test(name + '时禁止将查询失败当作空目录创建', async () => {
  const f = fixture({ Root: listing, 'Root:again': listing });
  try { await assert.rejects(f.directories.prepare(task({ analysis: {} }))); assert.equal(f.creates().length, 0); }
  finally { f.close(); }
});

test('创建超时后再次查询：找到实际创建结果就恢复，查不到也不盲目重建', async () => {
  for (const committed of [true, false]) {
    const f = fixture(); let writes = 0;
    const run = async (command, args) => {
      if (args.includes('+create-folder') && args.includes('友商分析')) {
        writes++;
        if (committed) f.pages.set(args[args.indexOf('--folder-token') + 1], [folder('友商分析', 'Recovered')]);
        throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
      }
      return f.run(command, args);
    };
    try {
      const resolver = new FeishuDirectories(f.store, { command: '/mock/lark-cli', run });
      await assert.rejects(resolver.prepare(task({ analysis: {} })), e => e.code === 'TIMEOUT');
      const restarted = new FeishuDirectories(f.store, { command: '/mock/lark-cli', run });
      const t = task({ analysis: {} });
      if (committed) { await restarted.prepare(t); assert.equal(t.analysisIndex.folderToken, 'Recovered'); }
      else await assert.rejects(restarted.prepare(t), e => e.code === 'FOLDER_CREATE_UNCONFIRMED');
      assert.equal(writes, 1);
    } finally { f.close(); }
  }
});

test('根目录切换后不复用旧目录下的日报，内部资料各级目录逐层复用', async () => {
  const f = fixture({ Root: [folder('全量信息库', 'Library'), folder('日报', 'Daily')], NewRoot: [folder('全量信息库', 'NewLibrary'), folder('日报', 'NewDaily'), folder('内部资料', 'Material')], Material: [folder('原始资料', 'Source'), folder('逐字稿', 'Transcript'), folder('会议纪要', 'Minutes')] });
  try {
    await f.directories.prepare(task({ briefing: { kind: 'daily' } }));
    const t = task({ feishuRoot: { rootName: '行研工作台', folderToken: 'NewRoot' }, briefing: { kind: 'daily' }, internal: {} });
    await f.directories.prepare(t); assert.equal(t.briefingLibrary.folderToken, 'NewDaily');
    assert.equal(t.internalFolders.materialFolderToken, 'Material'); assert.equal(t.internalFolders.transcriptFolderToken, 'Transcript');
    assert.equal(t.internalFolders.minutesFolderToken, 'Minutes'); assert.equal(f.creates().length, 0);
  } finally { f.close(); }
});

test('保存锁返回服务端已复用的analysisIndex，目录检查失败后不继续持锁', async () => {
  const f = fixture({ Root: [folder('友商分析', 'Analysis')] }), t = task({ analysis: {} });
  let resolveCalls = 0;
  const s = { store: f.store, active: new Map([[t.id, { controller: new AbortController() }]]), require: () => t, save() {},
    directories: { async prepare(...args) { resolveCalls++; return f.directories.prepare(...args); } } };
  f.store.saveTerminal({ id: t.terminalId, taskId: t.id, deliveryRequestId: 'request', activity: 'waiting_input' });
  try {
    const writes = new CloudWrites(s), snapshot = await writes.acquire(t.id, 'request');
    assert.equal(resolveCalls, 1); assert.equal(snapshot.analysisIndex.folderToken, 'Analysis');
    t.status = 'ready'; writes.release(t.id); assert.equal(writes.locks.size, 0);
    t.status = 'running';
    s.directories.prepare = async () => { throw Error('directory failure'); };
    await assert.rejects(writes.acquire(t.id, 'request'), /directory failure/); assert.equal(writes.locks.size, 0);
    assert.throws(() => writes.assertOwner(t), /先获取/);
  } finally { f.close(); }
});

test('获取目录时取消不会发送创建请求', async () => {
  const f = fixture(), controller = new AbortController();
  try {
    const resolver = new FeishuDirectories(f.store, { command: '/mock/lark-cli', run: async (...args) => { const r = await f.run(...args); controller.abort(); return r; } });
    await assert.rejects(resolver.prepare(task({ analysis: {} }), controller.signal), e => e.name === 'AbortError');
    assert.equal(f.creates().length, 0);
  } finally { f.close(); }
});

test('PRD7466 缺少公司目录时创建公司追踪和公司档案，重试复用新目录', async () => {
  const f = fixture({ Root: [document('全量信息库', 'NotFolder')] });
  try {
    const first = task({ industry: {} });
    await f.directories.prepare(first);
    assert.equal(first.industryLibrary.folderToken, 'Created2');
    await f.directories.prepare(task({ industry: {} }));
    assert.deepEqual(f.creates().map(args => [args[args.indexOf('--folder-token') + 1], args[args.indexOf('--name') + 1]]), [['Root', '公司追踪'], ['Created1', '公司档案']]);
  } finally { f.close(); }
});

for (const name of ['公司档案', '全量信息', '全量信息库']) {
  test('公司档案原地使用公司追踪下的已有目录 ' + name, async () => {
    const f = fixture({Root:[folder('公司追踪','Tracking')],Tracking:[folder(name,'Existing')]});
    try {
      const current = task({industry:{}});
      await f.directories.prepare(current);
      assert.equal(current.industryLibrary.folderToken,'Existing');
      assert.equal(f.creates().length,0);
      assert.equal(f.pages.get('Tracking')[0].name,name);
    } finally { f.close(); }
  });
}

for (const secondName of ['公司档案', '全量信息', '全量信息库']) {
  test(`PRD6771 没有已确认目录时拒绝选择多个目录（${secondName}）`, async () => {
    const f = fixture({ Root: [folder('全量信息库', 'A'), folder(secondName, 'B')] });
    try {
      await assert.rejects(importLibrary(f.store, root(), app, f.run, { command: '/mock/lark-cli' }), { code: 'LIBRARY_FOLDER_AMBIGUOUS', status: 409 });
      await assert.rejects(f.directories.prepare(task({ industry: {} })), { code: 'LIBRARY_FOLDER_AMBIGUOUS', status: 409 });
      assert.deepEqual(library(f.store, root(), app).companies, []);
      assert.equal(f.creates().length, 0);
    } finally { f.close(); }
  });
}

test('PRD6771 新旧目录名指向同一目标时继续复用，且保留旧目录、索引和文档', async () => {
  const old = folder('全量信息库', 'Legacy'), index = document('公司索引', 'LegacyIndex');
  const alias = { name:'全量信息', type:'shortcut', token:'Alias', shortcut_info:{target_type:'folder', target_token:'Legacy'} };
  const contents = [index, document('后摩智能', 'LegacyCompany')];
  const f = fixture({ Root: [alias, old], Legacy: contents });
  try {
    const t = task({ industry: {} });
    await f.directories.prepare(t);
    assert.equal(t.industryLibrary.folderToken, 'Legacy');
    assert.equal(t.industryLibrary.manifestUrl, index.url);
    f.pages.set('Root', [old, folder('全量信息', 'Different')]);
    const count = f.calls.length;
    const restarted = new FeishuDirectories(f.store, { command: '/mock/lark-cli', run: f.run });
    const next = task({ industry: {} });
    await restarted.prepare(next);
    assert.equal(next.industryLibrary.folderToken, 'Legacy');
    assert.equal(next.industryLibrary.manifestUrl, index.url);
    assert.equal(f.calls.length, count);
    assert.equal(f.creates().length, 0);
    assert.equal(f.pages.get('Root')[0].name, '全量信息库');
    assert.deepEqual(f.pages.get('Legacy'), contents);
  } finally { f.close(); }
});

test('PRD6771 旧公司目录创建未确认时不会换新名字再次创建', async () => {
  const f = fixture(); let writes = 0;
  try {
    const run = (command, args) => {
      if (args.includes('+create-folder')) { writes++; throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }); }
      return f.run(command, args);
    };
    const old = new FeishuDirectories(f.store, { run, command: '/mock/lark-cli' });
    await assert.rejects(old.folder(app, 'Root', '全量信息库'), { code: 'TIMEOUT' });
    const next = new FeishuDirectories(f.store, { run, command: '/mock/lark-cli' });
    await assert.rejects(next.prepare(task({ industry: {} })), { code: 'FOLDER_CREATE_UNCONFIRMED' });
    assert.equal(writes, 1);
    f.pages.set('Root', [folder('全量信息库', 'Recovered')]);
    const t = task({ industry: {} });
    await next.prepare(t);
    assert.equal(t.industryLibrary.folderToken, 'Recovered');
    assert.equal(writes, 1);
  } finally { f.close(); }
});

test('PRD7466 旧子目录无需迁移，按功能在公司追踪下补建缺失目录，自定义资料目录留在原作用域', async () => {
  const f = fixture({ Root: [folder('全量信息库', 'Legacy'), folder('日报', 'OldDaily'), folder('专题追踪', 'Topics')] });
  try {
    const daily = task({ briefing: { kind: 'daily' } });
    await f.directories.prepare(daily);
    assert.equal(daily.briefingLibrary.folderToken, 'OldDaily');
    assert.equal(daily.industryLibrary.folderToken, 'Legacy');
    assert.equal(f.creates().length, 0);
    for (const t of [task({ briefing: { kind: 'weekly' } }), task({ analysis: {} }), task({ internal: {} })]) await f.directories.prepare(t);
    const custom = task({ internal: { directoryName: '访谈资料' } });
    await f.directories.prepare(custom);
    assert.deepEqual(f.creates().map(args => [args[args.indexOf('--folder-token') + 1], args[args.indexOf('--name') + 1]]), [
      ['Root', '公司追踪'], ['Created1', '周报'], ['Created1', '友商分析'], ['Created1', '其他资料'],
      ['Created4', '原始资料'], ['Created4', '逐字稿'], ['Created4', '会议纪要'],
      ['Root', '访谈资料'], ['Created8', '原始资料'], ['Created8', '逐字稿'], ['Created8', '会议纪要'],
    ]);
    assert.deepEqual(f.pages.get('Root').slice(0, 3), [folder('全量信息库', 'Legacy'), folder('日报', 'OldDaily'), folder('专题追踪', 'Topics')]);
  } finally { f.close(); }
});

test('PRD7466 无缓存时不猜测平铺与新路径冲突，已确认目录仍保留', async () => {
  const f = fixture({ Root: [folder('全量信息库', 'Legacy'), folder('公司追踪', 'Tracking')], Tracking: [folder('全量信息', 'Nested')] });
  try {
    await assert.rejects(f.directories.prepare(task({ industry: {} })), { code: 'LIBRARY_FOLDER_AMBIGUOUS' });
    await assert.rejects(importLibrary(f.store, root(), app, f.run, { command: '/mock/lark-cli' }), { code: 'LIBRARY_FOLDER_AMBIGUOUS' });
    f.store.saveSetting(libraryKey(root(), app), { rootFolderToken: 'Root', folderToken: 'Legacy', companies: [] });
    await importLibrary(f.store, root(), app, f.run, { command: '/mock/lark-cli' });
    assert.equal(library(f.store, root(), app).folderToken, 'Legacy');
    assert.equal(f.creates().length, 0);
  } finally { f.close(); }
});

test('PRD7466 跨机器只读发现公司和友商索引，已知链接仍可免目录列表直接读', async () => {
  const f = fixture({ Root: [folder('公司追踪', 'Tracking')], Tracking: [folder('全量信息', 'Nested'), folder('友商分析', 'Analysis')], Nested: [document('公司索引', 'CompanyIndex')], Analysis: [document('分析报告索引', 'AnalysisIndex')] });
  try {
    const run = (command, args) => args.includes('https://tenant.feishu.cn/docx/AnalysisIndex')
      ? { stdout: JSON.stringify({ ok: true, data: { document: { content: '{"reports":[]}' } } }) } : f.run(command, args);
    assert.equal((await importLibrary(f.store, root(), app, run, { command: '/mock/lark-cli' })).indexFound, true);
    assert.equal(library(f.store, root(), app).folderToken, 'Nested');
    const analysis = await refreshAnalysisLibrary(f.store, root(), app, run, { command: '/mock/lark-cli' });
    assert.equal(analysis.folderToken, 'Analysis');
    assert.match(analysis.manifestUrl, /AnalysisIndex$/);
    f.pages.set('Root', new Error('missing_scope'));
    assert.equal((await importLibrary(f.store, root(), app, run, { command: '/mock/lark-cli' })).indexFound, true);
    assert.equal((await refreshAnalysisLibrary(f.store, root(), app, run, { command: '/mock/lark-cli' })).folderToken, 'Analysis');
    assert.equal(f.creates().length, 0);
  } finally { f.close(); }
});

test('PRD7466 快捷方式不证明公司追踪父子路径，拒绝在范围外写入', async () => {
  const link = name => ({ name, type: 'shortcut', token: 'Link', shortcut_info: { target_type: 'folder', target_token: 'Foreign' } });
  for (const drive of [{ Root: [link('公司追踪')] }, { Root: [folder('公司追踪', 'Tracking')], Tracking: [link('友商分析')] }]) {
    const f = fixture(drive);
    try {
      await assert.rejects(f.directories.prepare(task({ analysis: {} })), { code: 'FOLDER_CHANGED' });
      assert.equal(f.creates().length, 0);
      assert.ok(f.calls.every(args => !args.includes('Foreign')));
    } finally { f.close(); }
  }
});

test('友商刷新在真实子进程中支持JS CLI入口，保留所选profile而非回退默认CLI', async () => {
  const f = fixture();
  try {
    const cli = resolve(f.dir, 'cli.mjs');
    writeFileSync(cli, 'import assert from "node:assert/strict";assert.deepEqual(process.argv.slice(2,4),["--profile","selected"]);console.log(JSON.stringify({ok:true,data:{document:{content:"{\\"reports\\":[]}"}}}));');
    f.store.saveSetting(analysisKey(root(), app), { folderToken: 'Analysis', manifestUrl: 'https://tenant.feishu.cn/docx/Index', reports: [] });
    const updated = await refreshAnalysisLibrary(f.store, root(), app, undefined, { command: cli });
    assert.deepEqual(updated.reports, []); assert.ok(updated.syncedAt);
  } finally { f.close(); }
});

test('调研提示词只允许复用保存锁中的目录，不再指示按缓存缺失首次创建', () => {
  for (const extra of [{}, { industry: {} }, { analysis: { companies: [], dimensions: [] } }, { briefing: { kind: 'daily', window: {} } }, { internal: { sourceType: 'url', source: 'https://example.com' } }]) {
    const prompt = cloudPrompt(task({ ...extra, prompt: 'test prompt' }), { writeClientPath: 'client', writeConfigPath: 'config', deliveryPath: 'receipt', deliveryRequestId: 'request' });
    assert.match(prompt, /禁止自行创建文件夹/); assert.match(prompt, /analysisIndex和internalFolders/);
    assert.doesNotMatch(prompt, /首次创建.*(?:子文件夹|根目录|内部资料目录|【会议纪要】|【逐字稿】|【原始资料】)/);
  }
});

test('原生任务通过实际HTTP保存锁取得已有目录，交付使用原日报token且不新建', async () => {
  const f = fixture({ Root: [folder('全量信息库', 'Library'), folder('日报', 'Daily')] });
  const host = mockHost(), runtimeDir = resolve(f.dir, 'runtime'); let snapshot;
  const runtime = await startRuntime({ port: 0, dataDir: runtimeDir, env: { RESEARCH_MODE: 'native' }, host,
    binding: { applicationSnapshot: () => app, requireBound: async () => ({ bound: true }), close() {} } });
  try {
    runtime.service.directories = new FeishuDirectories(runtime.service.store, { run: f.run, command: '/mock/lark-cli' });
    runtime.service.notifications.send = async () => {};
    runtime.service.setFeishuSettings({ rootName: '行研工作台', folderUrl: 'https://tenant.feishu.cn/drive/folder/Root' });
    host.sessionController.prompt = async request => {
      host.emit(request.sessionId, 'turn/start');
      const t = runtime.service.store.list().find(t => t.nativeSessionId === request.sessionId);
      const meta = runtime.service.store.terminal(t.terminalId);
      const { stdout } = await promisify(execFile)(process.execPath, [meta.writeClientPath, meta.writeConfigPath]);
      snapshot = JSON.parse(stdout);
      writeFileSync(meta.deliveryPath, JSON.stringify({ requestId: meta.deliveryRequestId, status: 'published', folderToken: snapshot.feishuRoot.folderToken,
        reportFolderToken: snapshot.briefingLibrary.folderToken, url: 'https://tenant.feishu.cn/docx/DailyReport', noUpdates: true, companies: [] }));
      host.emit(request.sessionId, 'turn/end', { kind: 'completed' }); return { accepted: true };
    };
    const t = await runtime.service.createAuthorized(briefingTask({ kind: 'daily', companies: ['后摩智能'], dimensions: ['技术路线'], sources: ['芯东西'] }, new Date()));
    await until(() => ['ready', 'failed'].includes(runtime.service.require(t.id).status));
    const completed = runtime.service.require(t.id);
    assert.equal(completed.status, 'ready', completed.error); assert.equal(completed.publication.reportFolderToken, 'Daily');
    assert.equal(snapshot.industryLibrary.folderToken, 'Library'); assert.equal(f.creates().length, 0);
    assert.ok(runtime.service.store.runtimeLogs().some(e => e.event === 'feishu.directories.finished' && e.details.taskId === t.id));
  } finally { await runtime.close(); f.close(); }
});
test('PRD468 同一专题复用总报和日报目录，发现已有总报不重建',async()=>{
 const {topicTask,topicDocumentKey,LEGACY_TOPIC_FOLDER}=await import('../server/topics.mjs');
 const legacy={rootName:LEGACY_TOPIC_FOLDER,replay:true};
 const f=fixture({Root:[folder('专题调研','Topics')],Topics:[folder('AI推理产业','Topic')],Topic:[document('人工保留的原始标题','ExistingTotal'),folder('日报','Daily')],Daily:[]});
 try{
  const first=task(topicTask({question:'AI推理产业',sources:['官网'],topicId:'11111111-1111-4111-8111-111111111111'},undefined,undefined,legacy));
  await f.directories.prepare(first);assert.equal(first.topicLibrary.folderToken,'Topic');assert.equal(first.topicLibrary.dailyFolderToken,'Daily');assert.equal(f.store.setting(topicDocumentKey(first)).url,'https://tenant.feishu.cn/docx/ExistingTotal');
  const daily=task(topicTask({question:'AI推理产业',sources:['官网'],topicId:first.topic.topicId},new Date('2026-11-15T01:00:00Z'),undefined,legacy));await f.directories.prepare(daily);
  assert.equal(daily.topicLibrary.folderToken,'Topic');assert.equal(daily.topicLibrary.dailyFolderToken,'Daily');assert.equal(f.creates().length,0);
   assert.equal(f.pages.get('Topic')[0].name,'人工保留的原始标题');
   assert.ok(f.calls.every(args=>args.includes('list')));
 }finally{f.close();}
});

test('PRD6497 新专题不复用旧根目录，旧专题重试优先复用精确 token 和原总报链接',async()=>{
 const {topicTask,topicDocumentKey,topicFolderKey,topicRootKey,LEGACY_TOPIC_FOLDER,TOPIC_FOLDER}=await import('../server/topics.mjs');
 const question='同名专题',topicId='11111111-1111-4111-8111-111111111111',research={question,sources:['官网']};
 const original='https://tenant.feishu.cn/docx/OriginalTotal';
 const f=fixture({Root:[folder('专题调研','LegacyWrong'),folder('专题调研','LegacyExact')],LegacyWrong:[folder(question,'WrongTopic')],LegacyExact:[folder('原目录名','ExactTopic')]});
 try{
  const old=task({...topicTask({...research,topicId},undefined,undefined,{rootName:LEGACY_TOPIC_FOLDER,replay:true}),publication:{url:original}});
  f.store.saveSetting(topicRootKey(old),{rootFolderToken:'Root',folderToken:'LegacyWrong'});
  f.store.saveSetting(topicFolderKey(old),{rootFolderToken:'Root',topicsFolderToken:'LegacyExact',folderToken:'ExactTopic',dailyFolderToken:'ExactDaily',name:'原目录名'});
  const newer=task(topicTask(research));assert.notEqual(newer.topic.topicId,topicId);
  await f.directories.prepare(newer);
  assert.deepEqual(f.creates().map(args=>[args[args.indexOf('--folder-token')+1],args[args.indexOf('--name')+1]]),[['Root',TOPIC_FOLDER],['Created1',question],['Created2','日报']]);
  const legacyRoot=f.store.setting(topicRootKey(old)),newRoot=f.store.setting(topicRootKey(newer));
  assert.equal(legacyRoot.folderToken,'LegacyWrong');assert.equal(newRoot.folderToken,'Created1');
  const count=f.calls.length,bound={controller:new AbortController()};
  f.store.saveTerminal({id:old.terminalId,taskId:old.id,deliveryRequestId:'request',activity:'waiting_input'});
  const s={store:f.store,active:new Map([[old.id,bound]]),require:()=>old,save(){},directories:new FeishuDirectories(f.store,{command:'/mock/lark-cli',run:f.run})};
  const snapshot=await new CloudWrites(s).acquire(old.id,'request');
  assert.equal(f.calls.length,count);
  assert.deepEqual([snapshot.topicLibrary.rootName,snapshot.topicLibrary.name,snapshot.topicLibrary.topicsFolderToken,snapshot.topicLibrary.folderToken,snapshot.topicLibrary.dailyFolderToken],
    [LEGACY_TOPIC_FOLDER,'原目录名','LegacyExact','ExactTopic','ExactDaily']);
  assert.equal(snapshot.topicDocument.url,original);assert.equal(f.store.setting(topicDocumentKey(newer)),null);
 }finally{f.close();}
});

test('英文任务在旧中文根目录下新建全部英文默认分支，中文重启后沿用', async t => {
  const first = fixture();
  t.after(() => first.close());
  const topic = topicTask({question:'日报',sources:['官网']}).topic;
  const inputs = [{topic}, {briefing:{kind:'daily'}}, {briefing:{kind:'weekly'}}, {analysis:{}}, {internal:{directoryName:'其他资料'}}];
  const run = async (f,reportLanguage) => {
    for (const input of inputs) await f.directories.prepare(task({reportLanguage,...input}));
  };
  await run(first,'en');
  const names = (f, parent) => (f.pages.get(parent) ?? []).map(file => file.name);
  const token = (parent,name) => first.pages.get(parent).find(file => file.name === name).token;
  assert.deepEqual(names(first,'Root'),['Topic Tracking','Company Tracking']);
  const company = token('Root','Company Tracking'), topics = token('Root','Topic Tracking');
  assert.deepEqual(names(first,company),['Company Profiles','Daily Reports','Weekly Reports','Competitor Analysis','Other Materials']);
  assert.deepEqual(names(first,token(company,'Other Materials')),['Source Files','Transcripts','Meeting Notes']);
  assert.deepEqual(names(first,topics),['日报']);
  assert.deepEqual(names(first,token(topics,'日报')),['Daily Reports']);
  const second = fixture(Object.fromEntries(first.pages));
  t.after(() => second.close());
  await run(second,'zh');
  assert.equal(second.creates().length,0);
  const paths = second.directories.knownPaths(root(),app);
  assert.equal(paths.topics,'Topic Tracking');
  assert.equal(paths.internal,'Company Tracking / Other Materials');
});

test('英文任务兼容混合目录，按用途匹配并保留用户创建的名称', async t => {
  const f = fixture({
    Root:[folder('公司追踪','Group'), folder('主题追踪','Topics'), folder('我的资料','Custom')],
    Group:[folder('公司档案','Profiles'), folder('日报','Daily'), folder('其他资料','Materials')],
    Topics:[folder('我的主题','UserTopic'), folder('Daily Digests','Archive')],
    UserTopic:[folder('日报','ExistingDaily')], Materials:[folder('逐字稿','Transcript')],
  });
  t.after(() => f.close());
  const prepare = async input => {
    const value = task({...input,reportLanguage:'en'});
    await f.directories.prepare(value);
    return value;
  };
  const {topicLibrary} = await prepare(topicTask({question:'我的主题',sources:['官网']}));
  assert.equal(topicLibrary.rootName,'主题追踪');
  assert.equal(topicLibrary.dailyFolderToken,'ExistingDaily');
  const archives = [];
  for await (const archive of digestArchiveFolders(token => f.directories.list(app,token),'Root')) archives.push(archive);
  assert.deepEqual(archives,[{token:'Archive',legacy:false,files:[]}]);
  const daily = await prepare({briefing:{kind:'daily'}});
  assert.equal(daily.industryLibrary.folderToken,'Profiles');
  assert.equal(daily.briefingLibrary.folderToken,'Daily');
  const materials = await prepare({internal:{directoryName:'其他资料'}});
  assert.equal(materials.internalFolders.transcriptFolderToken,'Transcript');
  assert.deepEqual(f.pages.get('Materials').map(file=>file.name),['逐字稿','Source Files','Meeting Notes']);
  assert.equal(f.creates().length,2);
  const custom = await prepare({internal:{directoryName:'我的资料'}});
  assert.equal(custom.internalFolders.materialFolderToken,'Custom');
  assert.deepEqual(f.pages.get('Custom').map(file=>file.name),['Source Files','Transcripts','Meeting Notes']);
});

test('并行中英文任务共用同一默认目录，无法确定唯一目标时不创建',async t => {
  const f = fixture();
  t.after(() => f.close());
  const same = await Promise.all(['en','zh'].map(language=>f.directories.materialFolder(app,'Root','其他资料',undefined,undefined,language)));
  assert.equal(same[0],same[1]);
  assert.equal(f.creates().length,2);
  const conflict = fixture({Root:[folder('主题追踪','One'),folder('Topic Tracking','Two')]});
  t.after(() => conflict.close());
  await assert.rejects(conflict.directories.prepare(task({...topicTask({question:'问答',sources:['官网']}),reportLanguage:'en'})),{code:'FOLDER_AMBIGUOUS'});
  assert.deepEqual(conflict.creates(),[]);
});

test('DSH 原生任务收到英文默认路径、中英文对应关系和原有目录 ID',t=>{
  const f = fixture();
  t.after(() => f.close());
  const context = input => handoffContext(task({reportLanguage:'en',...input}), {}, f.store).context;
  const topic = topicTask({question:'公司追踪',sources:['官网']}).topic;
  const daily = context({topic:{...topic,window:{display:'today'}}});
  assert.deepEqual(daily.主题.存储位置,['Topic Tracking','公司追踪','Daily Reports']);
  assert.equal(daily.飞书.同用途默认目录.日报,'Daily Reports');
  assert.equal(context({topicDigest:{}}).汇总.存储位置,'Topic Tracking / Daily Digests');
  const weekly = context({briefing:{kind:'weekly',window:{display:'week'}}});
  assert.equal(weekly.公司档案.目录,'Company Tracking / Company Profiles');
  assert.equal(weekly.报告.存储位置,'Company Tracking / Weekly Reports');
  assert.equal(context({analysis:{}}).存储位置,'Company Tracking / Competitor Analysis');
  const internal = context({internal:{directoryName:'其他资料'}});
  assert.equal(internal.原始资料.目录,'Other Materials');
  assert.deepEqual(internal.原始资料.子目录,['Source Files','Transcripts','Meeting Notes']);
  assert.equal(context({internal:{directoryName:'公司档案'}}).原始资料.目录,'公司档案');
  assert.equal(internal.飞书.根目录ID,'Root');
});

test('指定主题目录优先于主题追踪位置，日报汇总仍以追踪位置为起点', t=>{
  const f=fixture();
  t.after(()=>f.close());
  const {topic}=topicTask({question:'自定义主题',sources:['官网']});
  const locations={topics:{token:'AllTopics'},[topic.topicId]:{token:'OneTopic'}};
  const build=extra=>handoffContext(task({...extra,feishuRoot:{...root(),locations}}),{},f.store).context;
  const total=build({topic}).主题;
  assert.equal(total.存储起点,'主题目录ID');
  assert.equal(total.主题目录ID,'OneTopic');
  assert.deepEqual(total.存储位置,[]);
  assert.deepEqual(build({topic:{...topic,window:{display:'today'}}}).主题.存储位置,['日报']);
  const digest=build({topicDigest:{}}).汇总;
  assert.equal(digest.存储起点,'上级目录ID');
  assert.equal(digest.上级目录ID,'AllTopics');
  assert.equal(digest.存储位置,'汇总日报');
});
