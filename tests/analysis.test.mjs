import { analysisMarkdown } from '../server/analysis-gaps.mjs';
import { validateSavePayload } from '../server/queued-save-payload.mjs';
import { parseHandoff } from '../scripts/fixtures/agent-result.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { startRuntime } from '../server/runtime.mjs';
import { analysisInputSchema, analysisKey, analysisLibrary, analysisTaskCards, analysisTaskInput, mergeAnalysisDelivery, parseAnalysisManifest, refreshAnalysisLibrary } from '../server/analysis.mjs';
import { analysisDefaultPrompt, cleanAnalysisTitle } from '../server/analysis-defaults.mjs';
import { analysisReportSchema } from '../server/agent-delivery.mjs';
import { queuedSavePrompt } from '../server/queued-save-prompt.mjs';
import { REPORT_FORMAT, withReportFormat } from '../server/report-format.mjs';
import { libraryKey } from '../server/industry.mjs';
import { mockHost } from './fixtures/fake-native-host.mjs';
import { until } from './helpers.mjs';

const url = name => `https://example.feishu.cn/docx/${name}`;
const input = { companies: ['后摩智能', '光羽芯辰'], dimensions: ['主营业务及产品', '技术路线'] };
const requirements = '使用框图对比公司营收增长趋势';
const sourceCompany = name => ({ name, url: url(name === '后摩智能' ? 'HoumoSource' : 'OtherSource'), updatedAt: '2026-11-03T12:00:00+08:00', dimensions: ['主营业务及产品', '技术路线'], conflicts: 0, added: 3 });

async function setup({ omitReport = false, reportCompanies, insufficient = [] } = {}) {
  const dir = mkdtempSync(resolve(tmpdir(), 'analysis-ac-')), host = mockHost(), prompts = [], notifications = [];
  const binding = {
    requireBound: async () => ({ openId: 'ou_analysis', appId: 'cli_analysis' }),
    applicationSnapshot: () => ({ mode: 'default' }),
    async json(args) {
      if (args[0] === 'auth') return { appId: 'cli_analysis', identities: {
        user: { openId: 'ou_analysis', available: true, verified: true }, bot: { available: true, verified: true },
      } };
      assert.deepEqual(args.slice(0, 5), ['im', '+messages-send', '--as', 'bot', '--user-id']);
      notifications.push({ recipient: args[5], message: args[7], key: args[9] });
      return { ok: true };
    },
    registration: { snapshot: () => ({ status: 'idle' }) },
    close() {},
  };
  const runtime = await startRuntime({ port: 0, dataDir: dir, env: { RESEARCH_MODE: 'native' }, host, binding });
  const root = runtime.service.feishuSettings();
  runtime.service.store.saveSetting(libraryKey(root, { mode: 'default' }), { folderToken: 'libraryFolder', manifestUrl: url('LibraryManifest'), companies: [sourceCompany('后摩智能'), sourceCompany('光羽芯辰')] });
  host.sessionController.prompt = async request => {
    host.emit(request.sessionId, 'turn/start');
    const prompt=request.content[0].text; prompts.push(prompt);
    const {requestId,deliveryPath,context}=parseHandoff(prompt);
    const config={analysis:{companies:context.公司档案.公司,dimensions:context.公司档案.维度}};
    const reportUrl = url(`AnalysisReport${requestId.slice(0, 8)}`);
    const receipt = {
      requestId,
      status: 'published',
      folderToken: 'rootFolder',
      analysisFolderToken: 'analysisFolder',
      analysisManifestUrl: url('AnalysisManifest'),
      url: reportUrl,
      ...(omitReport ? {} : { report: { title: '友商分析 · 后摩智能 × 光羽芯辰', url: reportUrl, companies: reportCompanies ?? config.analysis.companies, dimensions: config.analysis.dimensions, updatedAt: '2026-11-03T18:00:00+08:00', insufficient } }),
    };
    writeFileSync(deliveryPath, JSON.stringify(receipt));
    host.emit(request.sessionId, 'turn/end', { kind: 'completed' });
    return { accepted: true };
  };
  return {
    ...runtime,
    host,
    prompts,
    notifications,
    root,
    async close() { await runtime.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test('AC-AN-01 友商分析默认Prompt、去重、至少两家公司与对比维度校验', () => {
  const normalized = analysisTaskInput({ companies: ['后摩智能', '后摩智能', '光羽芯辰'], dimensions: ['技术路线', '技术路线'], prompt: undefined });
  assert.equal(normalized.analysis.companies.length, 2);
  assert.equal(normalized.analysis.dimensions.length, 1);
  assert.equal(normalized.sources, '公司档案');
  assert.equal(normalized.prompt, `帮我从飞书根目录【公司档案】里，提取【后摩智能、光羽芯辰】的相关信息，在【技术路线】进行详细对比，输出这些公司的相同点、差异点及分析，可以使用图表来丰富报告的表达，在使用表格来做数据对比时，对于优势数据要做高亮处理。最终整理成带数据来源的报告，对比报告里的数据必须严格来自【公司档案】。将报告自动保存到飞书根目录的【友商分析】中
【报告内容要求】条目清晰，条目按照逻辑分类和分段，重点突出，只呈现结果不包含思考过程。
【信息来源显示格式】：来源为链接，链接条目名字：来源名字-日期，如：投中网-20250304`);
  assert.equal(normalized.prompt, analysisDefaultPrompt(['后摩智能', '光羽芯辰'], ['技术路线']));
  assert.match(analysisDefaultPrompt([], []), /提取【调研公司】的相关信息，在【对比维度】/);
  assert.throws(() => analysisInputSchema.parse({ companies: ['后摩智能'], dimensions: ['技术路线'] }), /至少选择两家公司/);
  assert.throws(() => analysisInputSchema.parse({ companies: ['后摩智能', '光羽芯辰'], dimensions: [] }), /至少选择一项/);
});

test('友商分析其他要求选填、进入默认 Prompt，但不覆盖手动 Prompt', () => {
  const original = analysisTaskInput(input);
  assert.deepEqual(original.analysis, input);
  assert.deepEqual(analysisTaskInput({ ...input, requirements: ' \n\t ' }), original);
  assert.throws(() => analysisTaskInput({ ...input, requirements: '字'.repeat(2001) }), /2000/);

  const withRequirements = analysisTaskInput({ ...input, requirements: ` ${requirements} ` });
  assert.equal(withRequirements.analysis.requirements, requirements);
  assert.equal(withRequirements.prompt, `${original.prompt}\n\n其他要求：${requirements}`);
  const queueMeta = { queuedSavePath: 'save.mjs', queuedSaveConfig: 'save.json' };
  const queued = queuedSavePrompt(withRequirements, queueMeta);
  assert.ok(queued.startsWith(`${withReportFormat(withRequirements.prompt)}\n\n`));
  assert.match(queued, /只读取以下所选公司的公司档案文档，比较所选维度，不补充库外事实/);
  assert.match(queued, /资料不足的公司放进 insufficient 数组/);

  const custom = '请按我手动编辑的方式呈现分析结果。';
  const edited = analysisTaskInput({ ...input, requirements, prompt: custom });
  assert.equal(edited.prompt, custom);
  assert.ok(queuedSavePrompt(edited, queueMeta).startsWith(`${custom}\n\n${REPORT_FORMAT}\n\n`));
});

test('AC-AN-02 只使用公司档案来源，生成报告元信息并复用友商分析目录', async () => {
  const f = await setup();
  try {
    const response = await fetch(`${f.url}/api/analysis/tasks`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...input, requirements }),
    });
    assert.equal(response.status, 202);
    const a = await response.json();
    await until(() => f.service.require(a.id).status === 'ready');
    const task = f.service.require(a.id);
    assert.equal(task.analysis.requirements, requirements);
    assert.equal(task.prompt, analysisDefaultPrompt(input.companies, input.dimensions, requirements));
    assert.ok(f.prompts[0].startsWith(task.prompt+'\n\n【工作台背景】'));
    assert.doesNotMatch(f.prompts[0], /保存锁|只提交|不生成本地/);
    assert.equal(task.report, null);
    assert.match(task.analysisReport.url, /\/docx\/AnalysisReport/);
    assert.equal(task.analysisReport.taskId, a.id);
    await until(() => f.service.require(a.id).notification?.status === 'sent');
    assert.deepEqual(f.notifications, [{ recipient: 'ou_analysis', message: `友商分析已完成\n${task.analysisReport.url}`, key: a.id }]);
    assert.match(f.prompts[0], /HoumoSource/);
    assert.match(f.prompts[0], /OtherSource/);
    assert.match(f.prompts[0], /insufficient/);
    assert.match(f.prompts[0], /严格来自【公司档案】/);
    assert.match(f.prompts[0], /分析报告索引/);

    const list = await (await fetch(`${f.url}/api/analysis/reports`)).json();
    assert.equal(list.reports.length, 1);
    assert.equal(list.reports[0].taskId, a.id);
    assert.equal(list.reports[0].companies.length, 2);
    assert.equal(list.reports[0].status, 'ready', '已发布报告带任务状态');
    assert.deepEqual(list.tasks, [], '已交付的任务不再补卡片');

    const b = await f.service.createAuthorized(analysisTaskInput(input));
    await until(() => f.service.require(b.id).status === 'ready');
    assert.match(f.prompts[1], /analysisFolder/);
    assert.match(f.prompts[1], /AnalysisManifest/);
    assert.equal(analysisLibrary(f.service.store, f.root, f.service.binding.applicationSnapshot()).reports.length, 2);
  } finally {
    await f.close();
  }
});

test('AC-AN-03 无公司档案报告时拒绝启动，缺失报告回执时失败且不写入历史', async () => {
  const missing = await setup();
  try {
    await assert.rejects(missing.service.createAuthorized(analysisTaskInput({ ...input, companies: ['后摩智能', '未收录公司'] })), error => error.status === 409 && /尚无公司档案报告/.test(error.message));
    assert.equal(missing.host.created, 0);
  } finally {
    await missing.close();
  }

  const invalid = await setup({ omitReport: true });
  try {
    const task = await invalid.service.createAuthorized(analysisTaskInput(input));
    await until(() => invalid.service.require(task.id).status === 'failed');
    assert.match(invalid.service.require(task.id).error, /友商分析未交付报告元信息/);
    assert.equal(analysisLibrary(invalid.service.store, invalid.root, invalid.service.binding.applicationSnapshot()).reports.length, 0);
    assert.deepEqual(invalid.notifications, [], '未验证报告没有通知');
  } finally {
    await invalid.close();
  }
});

test('AC-AN-04 友商分析索引校验与刷新保留本地会话关联', async () => {
  const report = { title: '报告', url: url('RemoteReport'), companies: ['后摩智能', '光羽芯辰'], dimensions: ['技术路线'], updatedAt: '2026-11-03T18:00:00+08:00', insufficient: [] };
  assert.equal(parseAnalysisManifest(JSON.stringify({ reports: [report] })).length, 1);
  assert.throws(() => parseAnalysisManifest('损坏'), error => error.code === 'LIBRARY_INVALID_JSON');
  assert.throws(() => parseAnalysisManifest(JSON.stringify({ reports: [report, report] })), error => error.code === 'LIBRARY_DUPLICATES');

  const dir = mkdtempSync(resolve(tmpdir(), 'analysis-refresh-'));
  try {
    const { Store } = await import('../server/store.mjs');
    const store = new Store(resolve(dir, 'test.sqlite'));
    const root = { rootName: '行研工作台' }, app = { mode: 'default' };
    const key = analysisKey(root, app);
    store.saveSetting(key, { folderToken: 'analysisFolder', manifestUrl: url('Manifest'), reports: [{ ...report, taskId: '11111111-1111-4111-8111-111111111111' }], syncedAt: null });
    const refreshed = await refreshAnalysisLibrary(store, root, app, async (command, args) => {
      assert.match(command, /lark-cli/);
      assert.ok(args.includes(url('Manifest')));
      return { stdout: JSON.stringify({ ok: true, data: { document: { content: JSON.stringify({ reports: [{ ...report, updatedAt: '2026-11-04T08:00:00+08:00' }] }) } } }) };
    }, { command: 'C:/test/lark-cli.exe' });
    assert.equal(refreshed.reports[0].taskId, '11111111-1111-4111-8111-111111111111');
    assert.ok(refreshed.syncedAt);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-AN-05 保留公司、维度和索引校验，旧版资料缺口说明不阻断交付', () => {
  const settings = new Map();
  const store = { setting: key => settings.get(key), saveSetting: (key, value) => settings.set(key, value) };
  const task = { id: '11111111-1111-4111-8111-111111111111', analysis: { companies: ['后摩智能', '光羽芯辰'], dimensions: ['技术路线'] }, feishuRoot: { rootName: '行研工作台' }, feishuApp: { mode: 'default' } };
  const report = { title: '报告', url: url('AnalysisReport'), companies: ['后摩智能', '光羽芯辰'], dimensions: ['技术路线'], updatedAt: '2026-11-03T18:00:00+08:00', insufficient: [] };
  const delivery = { analysisFolderToken: 'analysisFolder', analysisManifestUrl: url('AnalysisManifest'), report };
  assert.throws(() => mergeAnalysisDelivery(store, task, { ...delivery, analysisManifestUrl: undefined }), /缺少友商分析报告索引链接/);
  assert.throws(() => mergeAnalysisDelivery(store, task, { ...delivery, report: { ...report, dimensions: ['主营业务及产品'] } }), /全部对比维度/);
  assert.throws(() => mergeAnalysisDelivery(store, task, { ...delivery, report: { ...report, companies: ['后摩智能','其他'] } }), /全部公司/);
  const entry = mergeAnalysisDelivery(store, task, { ...delivery, report: { ...report, insufficient: ['未选择公司'] } });
  assert.deepEqual(entry.insufficient, []);
  assert.deepEqual(entry.insufficientReasons, ['未选择公司']);
  assert.equal(mergeAnalysisDelivery(store, task, delivery).url, report.url);
  assert.equal(analysisLibrary(store, task.feishuRoot, task.feishuApp).manifestUrl, delivery.analysisManifestUrl);
});

test('AC-AN-06 报告标题不展示内部任务 UUID', () => {
  const id = '82f1ca04-7b3b-477f-80de-ee1a33d51f8d';
  const clean = '友商分析 · 光羽芯辰 × 后摩智能 × 芯动力科技';
  assert.equal(cleanAnalysisTitle(`${clean} · ${id}`), clean);
  assert.equal(cleanAnalysisTitle(`${clean} - ${id.toUpperCase()}`), clean);
  assert.equal(cleanAnalysisTitle(`${clean}（${id}）`), clean);
  assert.equal(cleanAnalysisTitle(clean), clean);
  const parsed = analysisReportSchema.parse({ title: `${clean} · ${id}`, url: url('TitleReport'), companies: ['后摩智能', '光羽芯辰'], dimensions: ['技术路线'], updatedAt: '2026-11-03T18:00:00+08:00', insufficient: [] });
  assert.equal(parsed.title, clean);
});

test('AC-AN-07 友商分析卡片带任务状态，未发布任务补出卡片且不重复', () => {
  const settings = new Map();
  const root = { rootName: '行研工作台' }, otherRoot = { rootName: '另一个飞书目录' };
  const make = (id, companies, status, createdAt, extra = {}) => ({ id, feishuRoot: root, ...analysisTaskInput({ companies, dimensions: ['技术路线'] }), status, stage: 'research', createdAt, updatedAt: createdAt, ...extra });
  const ready = make('11111111-1111-4111-8111-111111111111', ['后摩智能', '光羽芯辰'], 'ready', '2026-11-03T10:00:00.000Z', { analysisReport: { url: url('ReportReady') } });
  const failed = make('33333333-3333-4333-8333-333333333333', ['后摩智能', '微纳核芯'], 'failed', '2026-11-10T08:38:30.409Z', { error: '友商分析未交付报告元信息' });
  const running = make('22222222-2222-4222-8222-222222222222', ['后摩智能', '九天睿芯'], 'running', '2026-11-10T12:00:00.000Z');
  const tasks = [running, failed, ready];
  const library = {
    folderToken: 'analysisFolder',
    manifestUrl: url('AnalysisManifest'),
    syncedAt: null,
    reports: [
      { title: ready.direction, url: url('ReportReady'), companies: ['后摩智能', '光羽芯辰'], dimensions: ['技术路线'], updatedAt: '2026-11-03T18:00:00+08:00', insufficient: [], taskId: ready.id },
      { title: failed.direction, url: url('ReportFailed'), companies: ['后摩智能', '微纳核芯'], dimensions: ['技术路线'], updatedAt: '2026-11-10T16:47:00+08:00', insufficient: ['微纳核芯'] },
    ],
  };
  const store = { setting: key => settings.get(key), saveSetting: (key, value) => settings.set(key, value), list: () => tasks };
  const cards = analysisTaskCards(store, library, root);
  assert.equal(cards.reports[1].createdAt,failed.createdAt);

  assert.equal(cards.reports.length, 2);
  assert.equal(cards.reports[0].status, 'ready');
  assert.equal(cards.reports[1].status, 'failed', '报告已发布但任务失败时，卡片必须暴露失败状态');
  assert.equal(cards.reports[1].taskId, failed.id, '缺少 taskId 时按公司集合匹配任务');
  assert.equal(cards.reports[1].url, url('ReportFailed'), '已发布报告仍可打开');

  assert.equal(cards.tasks.length, 1, '只有在跑的任务需要补卡片');
  assert.equal(cards.tasks[0].taskId, running.id);
  assert.equal(cards.tasks[0].status, 'running');
  assert.equal(cards.tasks[0].url, null, '未发布任务没有报告链接');
  assert.deepEqual(cards.tasks[0].companies, ['后摩智能', '九天睿芯']);
  assert.deepEqual(cards.tasks[0].dimensions, ['技术路线']);

  assert.equal(library.reports[0].status, undefined, '不得改写存储中的报告索引');
  assert.equal(settings.size, 0);

  const retried = make('44444444-4444-4444-8444-444444444444', ['后摩智能', '光羽芯辰'], 'ready', '2026-11-04T10:00:00.000Z', { analysisReport: { url: url('ReportReady') } });
  const updating = { ...retried, status: 'running' };
  const active = analysisTaskCards({ ...store, list: () => [updating, ...tasks] }, library, root);
  assert.equal(active.reports[0].taskId, updating.id, '调研中的卡片应打开当前会话');
  assert.equal(active.reports[0].url, library.reports[0].url);
  for (const status of ['interrupted','failed']) {
    const stopped = analysisTaskCards({ ...store, list: () => [{...updating,status}, ...tasks] }, library, root);
    assert.equal(stopped.reports[0].taskId, updating.id, '卡片重试必须指向本次失败的会话');
  }
  assert.equal(library.reports[0].taskId, ready.id);
  const again = analysisTaskCards({ ...store, list: () => [retried, ...tasks] }, library, root);
  assert.equal(again.tasks.length, 1, '重跑已发布的对比不重复出卡');
  assert.equal(again.reports.length, 2);

  const foreign = make('55555555-5555-4555-8555-555555555555', ['后摩智能', '登临科技'], 'running', '2026-11-11T09:00:00.000Z', { feishuRoot: otherRoot });
  const scoped = analysisTaskCards({ ...store, list: () => [foreign, ...tasks] }, library, root);
  assert.equal(scoped.tasks.length, 1, '其他飞书根目录下的任务不进入当前列表');
});

test('友商分析中断后在原会话继续，目录先同步也只显示一张已完成卡片', async () => {
  const f = await setup();
  try {
    f.host.sessionController.prompt = async ({sessionId}) => {
      f.host.emit(sessionId,'turn/start');
      f.host.emit(sessionId,'turn/end',{kind:'aborted',reason:{kind:'user'}});
    };
    const task = await f.service.createAuthorized(analysisTaskInput(input));
    const {store,nativeSessions} = f.service;
    await until(() => !f.service.active.has(task.id) && store.get(task.id).status === 'interrupted');
    const meta = nativeSessions.get(store.get(task.id).terminalId);
    const cards = async () => (await (await fetch(f.url+'/api/analysis/reports')).json());
    assert.equal((await cards()).tasks[0].status,'interrupted');
    f.host.emit(meta.sessionId,'turn/start');
    assert.equal((await cards()).tasks[0].status,'running');
    const report = { ...input, title:'友商分析 · 后摩智能 × 光羽芯辰', url:url('ContinuedReport'),
      updatedAt:new Date().toISOString(), insufficient:input.companies };
    const key = analysisKey(f.root,{mode:'default'});
    const index = {folderToken:'analysisFolder',manifestUrl:url('AnalysisManifest'),reports:[report]};
    const receipt = {requestId:meta.deliveryRequestId,status:'published',folderToken:'rootFolder',
      analysisFolderToken:index.folderToken,analysisManifestUrl:index.manifestUrl,url:report.url,report};
    for (const conflict of [{taskId:'another'}, {companies:['甲','乙']}, {dimensions:['其他']}]) {
      store.saveSetting(key,{...index,reports:[{...report,...conflict}]});
      assert.throws(()=>mergeAnalysisDelivery(store,store.get(task.id),receipt),/不同友商分析/);
    }
    store.saveSetting(key,index);
    writeFileSync(meta.deliveryPath,JSON.stringify(receipt));
    f.host.emit(meta.sessionId,'turn/end',{kind:'completed'});
    await until(()=>store.get(task.id).status==='ready');
    nativeSessions.observeDeliveries();
    const actual = await cards();
    assert.equal(actual.tasks.length,0);
    assert.equal(actual.reports.length,1);
    assert.equal(actual.reports[0].taskId,task.id);
    assert.equal(actual.reports[0].status,'ready');
    assert.deepEqual(store.get(task.id).runs.map(r=>r.status),['interrupted','completed']);
  } finally { await f.close(); }
});

test('原生友商分析把旧版整句缺口保留在已完成卡片，回执和索引提示分别填报', async t => {
  const insufficient = ['后摩未披露后续规格', '双方缺乏同条件性能测试'];
  const f = await setup({ insufficient });
  t.after(() => f.close());
  const task = await f.service.createAuthorized(analysisTaskInput(input));
  await until(() => f.service.require(task.id).status === 'ready');
  assert.match(f.prompts[0], /insufficientReasons/);
  const { reports, tasks } = await (await fetch(f.url + '/api/analysis/reports')).json();
  assert.equal(tasks.length, 0);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].status, 'ready');
  assert.deepEqual(reports[0].insufficient, []);
  assert.deepEqual(reports[0].insufficientReasons, insufficient);
});

test('回执、索引、旧缓存和排队保存统一拆分资料缺口，公司名只做精确匹配', () => {
  const long = '尚未披露'.repeat(45);
  const gaps = { insufficient:[' 后摩智能 ', '后摩智能', '双方缺少营收数据', long, null],
    insufficientReasons:['双方缺少营收数据', '后摩智能未披露量产时间'] };
  const report = { ...input, title:'分析报告', url:url('Comparison'), updatedAt:new Date().toISOString(), ...gaps };
  const task = { analysis: input };
  const payload = validateSavePayload(task, { report:'对比正文', ...gaps });
  for (const r of [payload, analysisReportSchema.parse(report), parseAnalysisManifest(JSON.stringify({reports:[report]}))[0],
      analysisLibrary({setting:key => key.startsWith('industry-analysis:') ? {reports:[report]} : null}, {}, {}).reports[0]]) {
    assert.deepEqual(r.insufficient, ['后摩智能']);
    assert.deepEqual(r.insufficientReasons, ['双方缺少营收数据', long, '后摩智能未披露量产时间']);
  }
  const text = analysisMarkdown(payload);
  assert.match(text, /资料不足[\s\S]*后摩智能[\s\S]*双方缺少营收数据/);
  assert.equal(analysisMarkdown({...payload,report:text}),text);
  assert.throws(() => validateSavePayload(task, gaps), /缺少报告正文/);
  assert.throws(() => analysisReportSchema.parse({...report,url:'https://example.com/fake'}));
});
