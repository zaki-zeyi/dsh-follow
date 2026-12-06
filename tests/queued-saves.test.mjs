import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { briefingKey } from '../server/briefings.mjs';
import { library, libraryKey, parseLibraryManifest } from '../server/industry.mjs';
import { QueuedSaveDocuments, jsonBlock, plainXml } from '../server/queued-save-documents.mjs';
import { QueuedSaves } from '../server/queued-saves.mjs';
import { queuedSavePrompt } from '../server/queued-save-prompt.mjs';
import { Store } from '../server/store.mjs';
import { ServiceError } from '../server/service-error.mjs';
import { startRuntime } from '../server/runtime.mjs';
import { defaultDigestPrompt } from '../server/topic-digest.mjs';
import { topicTask, topicScope, topicScheduleRequestKey, topicScheduleDate } from '../server/topics.mjs';
import { mockHost } from './fixtures/fake-native-host.mjs';
import { until } from './helpers.mjs';

const root = { rootName: '测试', folderToken: 'root' };
const app = { mode: 'default', profile: 'same-user', ownerOpenId: 'ou_one' };
const url = id => 'https://example.feishu.cn/docx/' + id;
const nameA = '后摩智能', nameB = '光羽芯辰';
const firstText = '后摩智能完成第二轮芯片流片';
const secondText = '后摩智能发布样片测评报告';
const otherText = '光羽芯辰发布新产品';
const fact = (company, key, text) => ({ company, key, text, date: '2026-11-20',
  dimension: '技术路线', sources: ['https://example.com/' + key] });
const first = fact(nameA, 'tapeout', firstText);
const second = fact(nameA, 'review', secondText);
const other = fact(nameB, 'release', otherText);

function cliFixture() {
  let sequence = 0;
  const docs = new Map();
  const writes = [];
  const activeReports = new Set();
  let maximumReports = 0;
  let afterUpdate = async () => {};
  let afterCreate = async () => {};
  let beforeReport = async () => {};
  function seed(id, title, folder, content) {
    docs.set(url(id), { id, title, folder, content, revision: 1 });
  }
  seed('one', nameA, 'company-folder', '<h2 id="heading">技术路线</h2><p>人工整理的历史记录</p>');
  seed('two', nameB, 'company-folder', '<h2 id="heading">技术路线</h2>');
  const adapter = new QueuedSaveDocuments('fixture', async (_command, args, { input }) => {
    const arg = name => args[args.indexOf(name) + 1];
    const token = args.includes('--doc') && arg('--doc');
    const doc = token && docs.get(token);
    assert.deepEqual(args.slice(0, 2), ['--profile', app.profile]);
    assert.equal(arg('--as'), 'user');
    let data;
    if (args.includes('list')) {
      data = { files: [...docs].filter(([, value]) => value.folder === arg('--folder-token'))
        .map(([url, value]) => ({ url, name: value.title, token: value.id, type: 'docx' })), has_more: false };
    } else if (args.includes('+create')) {
      const id = 'created' + ++sequence;
      const parent = args.includes('--parent-token') ? arg('--parent-token') : '';
      if (['daily-folder', 'weekly-folder'].includes(parent)) {
        activeReports.add(id);
        maximumReports = Math.max(maximumReports, activeReports.size);
        try { await beforeReport(); }
        finally { activeReports.delete(id); }
      }
      seed(id, arg('--title'), parent, input || '');
      await afterCreate(docs.get(url(id)));
      data = { document: { url: url(id) } };
    } else if (args.includes('+fetch')) {
      assert.ok(doc);
      data = { document: { document_id: doc.id, title: doc.title, revision_id: doc.revision,
        content: arg('--doc-format') === 'markdown' ? plainXml(doc.content) : doc.content } };
    } else if (args.includes('+update-title')) {
      docs.get(arg('--url')).title = arg('--title');
      data = {};
    } else if (args.includes('+update')) {
      assert.ok(doc);
      assert.equal(Number(arg('--revision-id')), doc.revision);
      writes.push({ id: doc.id, command: arg('--command'), content: input });
      doc.content = arg('--command') === 'overwrite' ? input : doc.content + input;
      doc.revision++;
      await afterUpdate(doc, input);
      data = { document: { revision_id: doc.revision } };
    } else throw new Error('Unexpected fake CLI arguments: ' + args.join(' '));
    return JSON.stringify({ ok: true, data });
  });
  return { docs, writes, adapter, seed, get maximumReports() { return maximumReports; },
    afterUpdate: fn => { afterUpdate = fn; },
    beforeReport: fn => { beforeReport = fn; }, afterCreate: fn => { afterCreate = fn; } };
}

const indexUpdatedAt = '2026-11-20T00:00:00.000Z';
const indexTitle = `<title id="page">公司索引 &amp; 原标题</title>`;
const indexCompany = (name, id, dimensions = ['技术路线']) => ({ name, url: url(id), updatedAt: indexUpdatedAt, dimensions, added: 1, conflicts: 0 });
const indexDependency = indexCompany(nameA, 'one');

function scopedIndexFixture(t, content) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const task = { id: '22222222-2222-4222-8222-222222222222', feishuApp: app, feishuRoot: root };
  const job = { id: 'index-job', taskId: task.id, status: 'pending', role: 'companyIndex', parent: 'company-folder', url: url('index') };
  const doc = { content, revision: 7 };
  const updates = [];
  const service = { store, cloudWrites: { completedOperations: () => [] } };
  const saved = () => store.saveJobs(task.id)[0];
  const documents = {
    async read(application, link, format) {
      assert.equal(application, app);
      assert.equal(link, job.url);
      assert.ok(!format || format === 'xml');
      return { ...doc };
    },
    async update(application, link, revision, data, anchor, replace) {
      assert.equal(application, app);
      assert.equal(link, job.url);
      assert.equal(revision, doc.revision);
      assert.match(saved().indexWriteDigest, /^[a-f0-9]{64}$/);
      updates.push({ anchor, replace, data });
      await fixture.mutate(data, anchor, replace);
    },
  };
  const queue = new QueuedSaves(service, documents, { scopedIndexWrites: true });
  const fixture = {
    doc, job, task, updates, saved, documents, service,
    write: (current = job, writer = queue, dependency = indexDependency, payload = {}) => writer.writeIndex(current, task, payload, dependency),
    mutate: async data => { doc.content += data; doc.revision++; },
  };
  return fixture;
}

test('scoped index appends only the manifest to a blank or title-only export', async t => {
  for (const [label, body] of [['blank', '  \n'], ['title-only', indexTitle]]) {
    await t.test(label, async t => {
      const fixture = scopedIndexFixture(t, body);
      const result = await fixture.write();
      assert.deepEqual(result, { url: fixture.job.url, entry: { ...indexDependency, taskId: fixture.task.id } });
      assert.deepEqual(fixture.updates.map(({ anchor, replace }) => [anchor, replace]), [[undefined, false]]);
      assert.equal(fixture.doc.content, body + fixture.updates[0].data);
      assert.deepEqual(await fixture.write(fixture.saved()), result);
      assert.equal(fixture.updates.length, 1);
    });
  }
});

test('scoped index replaces an anchored manifest and preserves its title and prior entries', async t => {
  const previous = indexCompany(nameB, 'two', ['历史维度', '研发 & 投入']);
  const existing = jsonBlock({ companies: [previous] }).replace('<pre ', "<pre block-id='manifest_1' ");
  const fixture = scopedIndexFixture(t, indexTitle + existing);
  fixture.mutate = async data => {
    const [entry] = parseLibraryManifest(plainXml(data)).slice(-1);
    fixture.doc.content = indexTitle + jsonBlock({ companies: [entry] }); // An incomplete readback is not success.
    fixture.doc.revision++;
  };
  await assert.rejects(fixture.write(), error => error.status === 503);
  fixture.doc.content = indexTitle + fixture.updates[0].data;
  const result = await fixture.write(fixture.saved());
  assert.deepEqual(fixture.updates.map(({ anchor, replace }) => [anchor, replace]), [['manifest_1', true]]);
  assert.deepEqual(parseLibraryManifest(plainXml(fixture.doc.content)), [previous, result.entry]);
});

test('scoped index creates a title-only analysis index before appending its first report', async t => {
  const title = '分析报告索引';
  const fixture = scopedIndexFixture(t, `<title>${title}</title>`);
  const indexUrl = fixture.job.url;
  delete fixture.job.url;
  Object.assign(fixture.job, { role: 'analysisIndex', parent: 'analysis-folder', title, unique: true });
  Object.assign(fixture.task, { direction: '分析报告', analysis: { companies: [nameA, nameB], dimensions: ['技术路线'] } });
  fixture.documents.find = async () => undefined;
  fixture.documents.create = async (application, parent, name, content) => {
    assert.deepEqual([application, parent, name, content], [app, fixture.job.parent, title, undefined]);
    assert.equal(fixture.saved().creating, true);
    return indexUrl;
  };
  const reportUrl = url('report');
  const result = await fixture.write(fixture.job, undefined, { url: reportUrl }, { insufficient: [nameB] });
  assert.equal(result.entry.url, reportUrl);
  assert.deepEqual(result.entry.insufficient, [nameB]);
  assert.deepEqual(fixture.updates.map(({ anchor, replace }) => [anchor, replace]), [[undefined, false]]);
  assert.equal(fixture.doc.content, `<title>${title}</title>` + fixture.updates[0].data);
  assert.deepEqual(JSON.parse(plainXml(fixture.updates[0].data)), { reports: [result.entry] });
});

test('scoped index refuses nonempty XML it cannot safely update', async t => {
  const manifest = jsonBlock({ companies: [] });
  const anchored = manifest.replace('<pre ', '<pre id="manifest" ');
  for (const [label, body] of [
    ['unanchored manifest', manifest], ['image only', '<img src="asset" />'], ['extra block', '<p></p>' + anchored],
    ['non-XML whitespace as body', '\u00a0'],
    ['alternate ID attribute', manifest.replace('<pre ', '<pre data-id="wrong" ')],
    ['body quoting an ID', manifest.replace('<pre ', `<pre note=' id="nested"' `)],
    ['duplicate IDs', anchored.replace('<pre ', '<pre block-id="other" ')],
    ['unexpected manifest fields', jsonBlock({ companies: [], extra: 'must preserve' }).replace('<pre ', '<pre id="manifest" ')],
    ['malformed code', anchored.replace('</code>', '<img src="asset" /></code>')],
  ]) {
    await t.test(label, async t => {
      const fixture = scopedIndexFixture(t, indexTitle + body);
      await assert.rejects(fixture.write(), error => error.status === 409);
      assert.deepEqual(fixture.updates, []);
      assert.equal(fixture.doc.content, indexTitle + body);
    });
  }
});

test('scoped index reconciles a lost append response after restart without resending it', async t => {
  const fixture = scopedIndexFixture(t, indexTitle);
  const lostResponse = new Error('synthetic response lost');
  fixture.mutate = async () => { throw lostResponse; }; // The first reads still show the pre-write revision.
  await assert.rejects(fixture.write(), error => error === lostResponse);
  // Even if scoped writes are no longer selected, the stored intent takes precedence.
  const resumed = new QueuedSaves(fixture.service, fixture.documents);
  await assert.rejects(fixture.write(fixture.saved(), resumed), error => error.status === 503);
  fixture.doc.content = indexTitle + fixture.updates[0].data + '<img src="asset" />';
  await assert.rejects(fixture.write(fixture.saved(), resumed), error => error.status === 503);
  fixture.doc.content = indexTitle + fixture.updates[0].data;
  fixture.doc.revision++;
  assert.equal((await fixture.write(fixture.saved(), resumed)).entry.taskId, fixture.task.id);
  assert.equal(fixture.updates.length, 1);
});

test('scoped index retries only a definite rejection and never appends over an unresolved legacy overwrite', async t => {
  const fixture = scopedIndexFixture(t, indexTitle);
  const apply = fixture.mutate;
  fixture.mutate = async () => { throw Object.assign(new ServiceError(428, 'synthetic rejection'), { definitelyRejected: true }); };
  await assert.rejects(fixture.write(), error => error.status === 428);
  assert.equal(fixture.saved().indexWriteDigest, undefined);
  fixture.mutate = apply;
  await fixture.write(fixture.saved());
  assert.equal(fixture.updates.length, 2);

  const legacy = scopedIndexFixture(t, indexTitle);
  const previous = indexCompany(nameB, 'two');
  legacy.job.previousIndex = [previous];
  legacy.job.updatedAt = indexUpdatedAt;
  await assert.rejects(legacy.write(), error => error.status === 503);
  legacy.doc.content += jsonBlock({ companies: [{ ...indexDependency, taskId: legacy.task.id }] });
  await assert.rejects(legacy.write(legacy.saved()), error => error.status === 503, 'missing prior entries is not success');
  legacy.doc.content = indexTitle + jsonBlock({ companies: [previous, { ...indexDependency, taskId: legacy.task.id }] });
  assert.equal((await legacy.write(legacy.saved())).entry.taskId, legacy.task.id);
  assert.deepEqual(legacy.updates, []);
});

function runClient(meta, payload) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [meta.queuedSavePath, meta.queuedSaveConfig], (error, stdout, stderr) => {
      if (error) reject(new Error(stderr || error.message));
      else resolve(JSON.parse(stdout));
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

function createTask(runtime, topic, kind) {
  return runtime.service.createAuthorized({
    direction: kind ? (kind === 'daily' ? '日报' : '周报') + ' · ' + topic : topic,
    sources: '来源',
    prompt: '测试交付持久化任务 ' + topic,
    ...(kind ? { briefing: { kind, companies: [nameA, nameB], dimensions: ['技术路线'], sources: ['来源'],
      requirements: '', window: { start: '2026-11-20T00:00:00Z', end: '2026-11-21T00:00:00Z', display: '测试区间' } } }
      : { industry: { companies: [nameA, nameB], dimensions: ['技术路线'], sources: ['来源'], requirements: '' } }),
  });
}

async function runtimeFor(dataDir, fixture, host, payloads, ended) {
  const binding = { applicationSnapshot: () => app, requireBound: async () => ({ openId: app.ownerOpenId }), close() {} };
  const directories = { async prepare(task) {
    task.feishuRoot = root;
    if (task.briefing) runtime.service.store.saveSetting(briefingKey(task), { folderToken: task.briefing.kind + '-folder' });
  } };
  const runtime = await startRuntime({ dataDir, port: 0, env: { RESEARCH_MODE: 'native' }, host, binding, directories, queuedDocuments: fixture.adapter });
  if (!runtime.service.store.setting('feishu')) {
    runtime.service.store.saveSetting('feishu', root);
    runtime.service.store.saveSetting(libraryKey(root, app), { rootFolderToken: 'root', folderToken: 'company-folder',
      companies: [[nameA, 'one'], [nameB, 'two']].map(([name, id]) => ({ name, url: url(id), dimensions: ['技术路线'] })) });
  }
  host.sessionController.prompt = async request => {
    const task = runtime.service.store.list().find(candidate => candidate.nativeSessionId === request.sessionId);
    if (!task) return { accepted: true };
    host.emit(request.sessionId, 'turn/start');
    const meta = runtime.service.store.terminal(task.terminalId);
    assert.match(readFileSync(meta.promptPath, 'utf8'), /无需申请锁/);
    assert.equal(meta.writeGuard, undefined);
    const payload = payloads.get(task.direction);
    assert.deepEqual(await runClient(meta, payload), { accepted: true });
    // The same HTTP handoff can be retried if the response was lost.
    assert.deepEqual(await runClient(meta, payload), { accepted: true });
    host.emit(request.sessionId, 'turn/end', { kind: 'completed' });
    ended.add(task.id);
    return { accepted: true };
  };
  return runtime;
}

test('PRD 6497 queued topic saves keep confirmed history and name new totals in the new folder', t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const queue = new QueuedSaves({store}, {});
  const when = new Date('2026-11-26T04:00:00Z');
  const research = {question:'测试历史专题',sources:['测试来源']};
  const task = (rootName, publication) => ({
    ...topicTask(research, when, 1, {rootName}), id:'task-' + rootName, feishuRoot:root, feishuApp:app, publication,
  });
  const fresh = task('专题追踪', {topicFolderToken:'NewTopic', topicDailyFolderToken:'NewDaily'});
  const legacy = task('专题调研', {topicFolderToken:'OldTopic', topicDailyFolderToken:'OldDaily', topicTotalUrl:url('oldTotal')});
  const flat = task('专题调研库', {reportFolderToken:'FlatArchive', url:url('flatTotal')});
  const jobs = candidate => queue.plan(candidate,{facts:[]});
  assert.deepEqual(jobs(fresh).map(job => [job.role,job.parent,job.url]), [['topicTotal','NewTopic',undefined],['report','NewDaily',undefined]]);
  assert.equal(jobs(fresh)[0].title,'测试历史专题专题追踪总报');
  assert.deepEqual(jobs(legacy).map(job => [job.role,job.parent,job.url]), [['topicTotal','OldTopic',url('oldTotal')],['report','OldDaily',undefined]]);
  assert.deepEqual(jobs(flat).map(job => [job.role,job.parent,job.url]), [['topicTotal','FlatArchive',url('flatTotal')]]);
  const flatPrompt = queuedSavePrompt(flat,{queuedSavePath:'save.mjs',queuedSaveConfig:'save.json'});
  assert.match(flatPrompt,/工作台不另建日报，不改名或移动原文档/);
  assert.doesNotMatch(flatPrompt,/report 为完整 Markdown 正文/);
});

test('PRD 6282 automatic and manual digest creation share readiness, saved prompt and the retry session', async () => {
  const dataDir = mkdtempSync(resolve(tmpdir(), 'digest-native-'));
  const fixture = cliFixture(), host = mockHost(), notices = [];
  const appId = 'cli_digest';
  let directoryReadError, waitBeforeTurn;
  const retryGate = Promise.withResolvers();
  const binding = { applicationSnapshot: () => app, requireBound: async () => ({ openId:app.ownerOpenId, appId }), close() {},
    async json(args) {
      if (args[0] === 'auth') return { appId, identities:{user:{openId:app.ownerOpenId,available:true,verified:true},bot:{available:true,verified:true}} };
      notices.push(args);
      return {ok:true};
    } };
  const directories = { async folder(_, parent, name) {
    if (parent === root.folderToken && name === '专题追踪') return 'topics-folder';
    if (parent === 'topics-folder' && name === '汇总日报') return 'digest-folder';
    throw new Error('unexpected folder');
  }, async list(_, parent) {
    if (directoryReadError) throw directoryReadError;
    if (parent === root.folderToken) return [{type:'folder',name:'专题追踪',token:'topics-folder'}];
    if (parent === 'topics-folder') return [{type:'folder',name:'汇总日报',token:'digest-folder'}];
    return fixture.adapter.files(app, parent);
  } };
  const runtime = await startRuntime({ dataDir, port:0, env:{RESEARCH_MODE:'native'}, host, binding, directories, queuedDocuments:fixture.adapter });
  try {
    const service = runtime.service, digest = service.topicDigest, store = service.store;
    const time = new Date('2026-11-26T04:00:00Z'), day = topicScheduleDate(time);
    let now = time.getTime();
    digest.now = () => now;
    store.saveSetting('feishu', root);
    const scope = topicScope(root, app), topicsApi = runtime.url + '/api/topics';
    const request = (path, method, body) => fetch(topicsApi + path, { method, headers:{'Content-Type':'application/json'}, body:JSON.stringify(body) });
    const generate = prompt => request('/digest', 'POST', {scope,prompt});
    const createDigest = (scopeArg = scope) => request('/digest/start', 'POST', {scope:scopeArg});
    const settings = (scope, prompt) => request('/digest/settings', 'PUT', {scope,prompt});
    const retry = () => request('/retry-failed-dailies', 'POST', {scope});
    const card = async () => (await fetch(topicsApi)).json();
    const prompt = '请先比较两项结论，再聚合全部专题日报摘要。';
    assert.equal((await card()).digestPrompt, defaultDigestPrompt);
    assert.equal((await createDigest('other-scope')).status,409);
    assert.equal((await settings('outdated-scope', prompt)).status,409);
    assert.deepEqual(await (await settings(scope, prompt)).json(), {prompt});
    assert.equal((await card()).digestPrompt,prompt);
    assert.equal(host.created,0);
    const topicId = '33333333-3333-4333-8333-333333333333';
    const input = { topicId, question:'验证日报来源', sources:['测试来源'] };
    const task = { ...topicTask(input, time, {startDaysAgo:1,startTime:'00:00',endDaysAgo:0,endTime:'00:00'}),
      id:'source-report', createdAt:time.toISOString(), status:'ready', feishuApp:app, feishuRoot:root,
      notificationRecipient:app.ownerOpenId, notificationApp:{...app,appId},
      scheduled:{kind:'topic',scheduledFor:time.toISOString()}, publication:{status:'published',url:url('sourceReport')} };
    fixture.seed('sourceReport', '源日报', 'topic-daily-folder', '## 摘要\n测试原日报的完整摘要。');
    fixture.seed('archiveNotes', '归档备注', 'digest-folder', '<p>现有文档，必须保留</p>');
    store.saveSetting('topic-schedules', { [`${scope}:${topicId}`]:{ topicId,scope,enabled:true,time:'12:00', research:input } });
    store.save(task);
    store.saveRequest(topicScheduleRequestKey(scope,topicId,day), '', task.id);
    digest.expect(scope, day, topicId);

    const summary = '按编辑后的要求输出综合观察。[来源](https://example.com/evidence?a=1&b=2)';
    const prompts = [];
    host.sessionController.prompt = async request => {
      const current = store.list().find(candidate => candidate.nativeSessionId === request.sessionId);
      const meta = store.terminal(current.terminalId);
      prompts.push({id:request.sessionId,message:request.content[0].text,path:meta.promptPath,text:readFileSync(meta.promptPath,'utf8')});
      if (waitBeforeTurn) await waitBeforeTurn;
      host.emit(request.sessionId, 'turn/start');
      if (prompts.length < 4) host.emit(request.sessionId, 'turn/end', {kind:'error'});
      else {
        assert.deepEqual(await runClient(meta, {report:summary}), {accepted:true});
        assert.deepEqual(await runClient(meta, {report:summary}), {accepted:true});
        host.emit(request.sessionId, 'turn/end', {kind:'completed'});
      }
      return {accepted:true};
    };
    await digest.tick();
    const failed = await until(() => store.list().find(candidate => candidate.topicDigest && candidate.status === 'failed' && !service.active.has(candidate.id)));
    assert.ok(prompts[0].text.startsWith(prompt));
    assert.deepEqual(await (await settings(scope, '供下次自动汇总使用的新默认提示词。')).json(), {prompt:'供下次自动汇总使用的新默认提示词。'});
    assert.equal(host.created, 1);
    await digest.tick(); // persist the first retry deadline
    now += 16_000;
    await digest.tick();
    await until(() => prompts.length === 2 && store.get(failed.id)?.status === 'failed' && !service.active.has(failed.id));
    assert.equal(prompts[0].id, prompts[1].id);
    assert.ok(prompts[1].text.startsWith(prompt));
    assert.equal((await card()).digestRetryable,true);
    // AI 会话详情 → 重试任务 uses the generic task API. A source can be
    // replaced between turns; update its snapshot before dispatching the retry.
    const retryTask = () => fetch(`${runtime.url}/api/tasks/${failed.id}/retry`, {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({stage:'research'}),
    });
    fixture.seed('updatedSourceReport', '更新后的源日报', 'topic-daily-folder', '## 摘要\n已核对替换后的日报摘要。');
    store.save({...task,publication:{status:'published',url:url('updatedSourceReport')}});
    assert.equal((await retryTask()).status,202);
    const retried = await until(() => {
      const current = store.get(failed.id);
      return current.status === 'failed' && current.runs.length === 3 && !service.active.has(failed.id) && current;
    });
    assert.equal(retried.nativeSessionId, failed.nativeSessionId);
    assert.equal(prompts.length,3, 'a successful task retry must dispatch to the host');
    assert.equal(prompts[0].id,prompts[2].id);
    assert.ok(prompts[2].text.startsWith(prompt));
    assert.match(prompts[2].text, /\/docx\/updatedSourceReport/);

    store.saveSetting('feishu', {...root,folderToken:'otherRoot'});
    assert.equal((await retryTask()).status,409);
    store.saveSetting('feishu', root);
    host.emit(failed.nativeSessionId, 'turn/start'); // A turn started directly in the host.
    try {
      assert.equal((await retryTask()).status,409);
      assert.deepEqual(await (await retry()).json(), {accepted:0,rejected:[],digestRetry:null});
      assert.equal(prompts.length,3);
    } finally { host.emit(failed.nativeSessionId, 'turn/end', {kind:'error'}); }
    // Simulate a source going back to failed before the next batch retry.
    // Keep the real retry queue but gate execution so this test controls publication.
    const drain = service.drain;
    service.drain = () => {};
    store.save({ ...task, status:'failed', runs:[] });
    assert.equal((await retryTask()).status,409); // The digest must wait for the source.
    const response = await retry();
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), {accepted:1,rejected:[],digestRetry:'waiting'});
    assert.deepEqual(await (await retry()).json(), {accepted:0,rejected:[],digestRetry:null});
    await digest.tick();
    assert.equal(prompts.length,3);
    assert.deepEqual((await card()).digestGeneration, {date:day,status:'waiting',taskId:failed.id,prompt});
    assert.equal(service.queue.shift().id,task.id);
    // A genuine conflict introduced after the model turn starts must leave the
    // accepted draft intact. Once gone, publication retries the saved draft, not AI.
    fixture.seed('legacyTotal', '汇总日报专题调研总报', 'digest-folder', '<p>旧专题</p>');
    waitBeforeTurn = retryGate.promise;
    store.save(task);
    service.drain = drain;
    await digest.tick();
    await until(() => prompts.length === 4);
    assert.deepEqual((await card()).digestGeneration,{date:day,status:'retry_queued',taskId:failed.id,prompt});
    assert.equal(prompts[3].id, failed.nativeSessionId);
    assert.notEqual(prompts[3].path, prompts[2].path);
    assert.ok(prompts[3].message.includes(prompts[3].path));
    assert.match(prompts[3].message, /同一任务的重试/);
    waitBeforeTurn = null;
    retryGate.resolve();
    await until(async () => {
      await digest.tick();
      return store.runtimeLogs({limit:30}).some(row=>row.event==='topic.digest.retry' && row.details.code==='DIGEST_FOLDER_CONFLICT');
    });
    assert.ok(store.get(failed.id).queuedSave);
    assert.deepEqual((await card()).digestGeneration,{date:day,status:'archive_failed',taskId:failed.id,prompt});
    assert.equal(notices.length,0);
    fixture.docs.delete(url('legacyTotal')); // Simulates the folder owner resolving the genuine conflict.
    const priorArchive = {date:'2026-11-25',url:url('priorDigest')};
    digest.save(scope, priorArchive.date, {url:priorArchive.url,sent:true});
    fixture.afterCreate(async doc => {
      if (doc.folder !== 'digest-folder') return;
      // Feishu created the document, but the first XML readback is incomplete.
      doc.originalContent = doc.content;
      doc.content = doc.content.replace(/<a [^>]+>/g, '<a>');
    });
    assert.deepEqual(await (await retry()).json(), {accepted:0,rejected:[],digestRetry:'archive'});
    await until(async () => {
      await digest.tick();
      return store.runtimeLogs({limit:30}).some(row => row.event === 'topic.digest.retry' && row.details.code === 'DIGEST_READBACK_INCOMPLETE');
    });
    fixture.afterCreate(async () => {});
    const [[pendingUrl, pendingDoc]] = [...fixture.docs].filter(([,entry]) => entry.folder === 'digest-folder' && entry.title.startsWith('汇总日报 · '));
    assert.ok(store.get(failed.id).queuedSave);
    assert.deepEqual(digest.latest(scope), priorArchive);
    assert.equal(digest.remoteVisible(scope, {date:day,url:pendingUrl}), null);
    assert.equal(notices.length, 0);
    assert.equal((await card()).digestGeneration.status, 'archive_failed');
    assert.match((await card()).digestGeneration.deliveryIssue, /读回校验/);
    // A readback may spell the same source link differently. Retry delivery,
    // even if that day's source report is no longer locally marked ready.
    const rendered = pendingDoc.originalContent.replace(
      '[来源](https://example.com/evidence?a=1&amp;b=2)',
      '<a href="https://example.com/evidence?a=1&amp;b=2">[来源]</a>',
    ).replace('href="https://example.feishu.cn/docx/sourceReport"',
      "id='citation' href = 'https&#58;//example.feishu.cn/docx/sourceReport/?from=doc&amp;view=full#citation'");
    assert.notEqual(rendered, pendingDoc.originalContent);
    pendingDoc.content = rendered.replace('evidence?a=1', 'wrong?a=1');
    store.save({...task,status:'interrupted'});
    assert.deepEqual(await (await retry()).json(), {accepted:0,rejected:[],digestRetry:'archive'});
    await digest.active;
    assert.equal(digest.manualStatus(scope).status, 'archive_failed', 'a different anchor URL does not satisfy readback');
    assert.equal(notices.length, 0);
    // Simulate upgrading with a document already created by the old worker.
    const {linkedHashes, ...legacyIntent} = digest.days(scope)[day].intent;
    assert.ok(Object.keys(linkedHashes).length);
    digest.save(scope, day, {intent:legacyIntent});
    pendingDoc.content = rendered;
    assert.deepEqual(await (await retry()).json(), {accepted:0,rejected:[],digestRetry:'archive'});
    const finished = await until(async () => {
      await digest.tick();
      return digest.manualStatus(scope)?.status === 'sent' && store.get(failed.id);
    });
    assert.equal(finished.status,'ready');
    assert.equal(prompts.length, 4);
    assert.equal(prompts[0].id, prompts[3].id);
    assert.ok(prompts[3].text.startsWith(prompt));
    assert.doesNotMatch(prompts[3].text, /供下次自动汇总使用/);
    const [[digestUrl, doc]] = [...fixture.docs].filter(([,entry]) => entry.folder === 'digest-folder' && entry.title.startsWith('汇总日报 · '));
    assert.equal(fixture.docs.get(url('archiveNotes')).content,'<p>现有文档，必须保留</p>');
    assert.match(doc.content,/按编辑后的要求输出综合观察/);
    assert.match(doc.content,/测试原日报的完整摘要/);
    assert.match(doc.originalContent,/href="https:\/\/example\.feishu\.cn\/docx\/sourceReport"/);
    assert.equal(digestUrl,pendingUrl);
    assert.equal(finished.publication.url,digestUrl);
    assert.equal(notices.length, 1);
    assert.equal((await generate('当天汇总已存在，不应创建另一份文档。')).status, 409);
    assert.equal((await createDigest()).status,409);
    const {digest:archived,digestGeneration,digestDate,digestRetryable,digestCanCreate} = await card();
    assert.equal(digestCanCreate,false);
    assert.deepEqual(archived,{date:day,url:digestUrl});
    assert.equal(digestDate,day);
    assert.equal(digestGeneration.taskId,finished.id);
    assert.equal(digestRetryable,false);
    assert.deepEqual(await (await retry()).json(), {accepted:0,rejected:[],digestRetry:null});
    // A fresh local day record must still respect a document already in Drive.
    store.deleteSetting('topic-digests:' + scope);
    assert.equal((await generate('飞书已经归档，不应启动另一个汇总会话。')).status, 409);
    assert.equal(host.created, 1);
    assert.equal(notices.length, 1);

    const nextDate = new Date(time.getTime() + 86_400_000), nextDay = topicScheduleDate(nextDate);
    now = nextDate.getTime();
    const nextReport = { ...task, id:'next-source-report', status:'failed', scheduled:{...task.scheduled,scheduledFor:nextDate.toISOString()} };
    store.save(nextReport);
    store.saveRequest(topicScheduleRequestKey(scope,topicId,nextDay), '', nextReport.id);
    digest.expect(scope, nextDay, topicId);
    assert.equal((await card()).digestCanCreate,false);
    assert.equal((await createDigest()).status,409);
    store.save({...nextReport,status:'ready'});
    assert.equal((await card()).digestCanCreate,true);

    directoryReadError = Object.assign(new Error('fixture must not leak'), {code:'FOLDER_LIST_INCOMPLETE'});
    assert.equal((await createDigest()).ok,false);
    assert.deepEqual((await card()).digestGeneration,{date:nextDay,status:'start_failed',startIssue:'飞书目录未读取完整，请检查连接后重试。'});
    assert.equal(host.created,1);
    directoryReadError = null;

    const gate = Promise.withResolvers();
    waitBeforeTurn = gate.promise;
    let created;
    try {
      const launched = await createDigest();
      assert.equal(launched.status,202);
      ({task:created} = await launched.json());
      assert.equal(created.prompt,'供下次自动汇总使用的新默认提示词。');
      const rejoin = await createDigest();
      assert.equal(rejoin.status,200);
      assert.equal((await rejoin.json()).task.id,created.id);
      await digest.tick();
      assert.equal((await card()).digestCanCreate,false);
      const active = await card();
      assert.equal(active.digestGeneration.taskId,created.id);
      assert.ok(!active.digestGeneration.startIssue);
    } finally { gate.resolve(); }
    await until(async () => { await digest.tick(); return digest.manualStatus(scope)?.status === 'sent'; });
    assert.equal(host.created,2);
    assert.equal(notices.length,2);
    assert.equal((await createDigest()).status,409);
  } finally { retryGate.resolve(); await runtime.close(); rmSync(dataDir,{recursive:true,force:true}); }
});

test('同一公司按文档排队且重启后去重，其他公司和日报周报并行，索引独立合并', async () => {
  const dataDir = mkdtempSync(resolve(tmpdir(), 'queued-saves-'));
  const fixture = cliFixture(), host = mockHost(), ended = new Set();
  const payloads = new Map([
    ['第一轮', { facts: [first] }],
    ['日报 · 第二轮', { report: '日报内容', facts: [first, second] }],
    ['周报 · 第三轮', { report: '周报内容', facts: [other] }],
  ]);
  let failAfterWrite;
  const holdFirst = new Promise(resolve => { failAfterWrite = resolve; });
  fixture.afterUpdate(async doc => {
    if (doc.id !== 'one') return;
    await holdFirst;
    throw Object.assign(new Error('remote response lost'), { code: 'ECONNRESET' });
  });
  let releaseReports;
  const holdReports = new Promise(resolve => { releaseReports = resolve; });
  fixture.beforeReport(() => holdReports);
  let runtime = await runtimeFor(dataDir, fixture, host, payloads, ended);
  try {
    const firstTask = await createTask(runtime, '第一轮');
    await until(() => fixture.docs.get(url('one')).content.includes(firstText));
    const [daily, weekly] = await Promise.all([createTask(runtime, '第二轮', 'daily'), createTask(runtime, '第三轮', 'weekly')]);
    await until(() => fixture.maximumReports === 2 && ended.has(firstTask.id) && ended.has(daily.id) && ended.has(weekly.id));
    releaseReports();
    await until(() => runtime.service.require(weekly.id).status === 'ready');
    assert.equal(runtime.service.require(daily.id).stage, 'waiting_save');
    assert.ok(runtime.service.require(daily.id).publication.url);
    assert.deepEqual(fixture.writes.filter(write => write.id === 'one').map(write => write.command), ['block_insert_after']);
    assert.equal(host.calls.filter(call => call.kind === 'create').length, 3);
    const before = runtime.service.store.saveJobs(daily.id);
    assert.ok(before.every(job => !JSON.stringify(job).includes(firstText)));
    const meta = runtime.service.store.terminal(runtime.service.require(daily.id).terminalId);
    assert.ok(readdirSync(meta.cwd).every(name => !name.startsWith('report-')));

    const closed = runtime.close();
    failAfterWrite();
    await closed;
    fixture.afterUpdate(async () => {});
    runtime = await runtimeFor(dataDir, fixture, host, payloads, ended);
    await until(() => [firstTask, daily, weekly].every(task => runtime.service.require(task.id).status === 'ready'));
    const content = fixture.docs.get(url('one')).content;
    assert.equal(content.split(firstText).length - 1, 1);
    assert.equal(content.split(secondText).length - 1, 1);
    assert.ok(content.includes('人工整理的历史记录'));
    assert.equal(fixture.writes.filter(write => write.id === 'one').length, 2);
    assert.ok(fixture.docs.get(url('two')).content.includes(otherText));
    const index = [...fixture.docs.values()].filter(doc => doc.title === '公司索引');
    assert.equal(index.length, 1);
    assert.deepEqual(parseLibraryManifest(plainXml(index[0].content)).map(entry => entry.name).sort(), [nameA, nameB].sort());
    assert.equal(library(runtime.service.store, root, app).companies.length, 2);
    assert.equal(host.calls.filter(call => call.kind === 'create').length, 3);
  } finally {
    releaseReports();
    failAfterWrite();
    await runtime.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('公司日报向原宿主会话重发 Prompt，宿主拒收时仍显示失败', async () => {
  const dataDir = mkdtempSync(resolve(tmpdir(), 'daily-prompt-retry-'));
  const fixture = cliFixture(), host = mockHost();
  const runtime = await runtimeFor(dataDir, fixture, host, new Map(), new Set());
  const {service, url} = runtime;
  const gate = Promise.withResolvers(), received = [];
  host.sessionController.prompt = async request => {
    received.push(request);
    if (received.length === 1) {
      host.emit(request.sessionId, 'turn/start');
      host.emit(request.sessionId, 'turn/end', {kind:'error'});
      return {accepted:true};
    }
    return gate.promise;
  };
  try {
    const task = await createTask(runtime, '原会话重发', 'daily');
    const failed = await until(() => {
      const current = service.require(task.id);
      return current.status === 'failed' && !service.active.has(task.id) && current;
    });
    // Older incomplete bindings can retain the session ID without a terminal ID.
    delete failed.terminalId;
    service.store.save(failed);
    const response = await fetch(`${url}/api/tasks/${task.id}/retry`, {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({stage:'research'}),
    });
    assert.equal(response.status, 202);
    await until(() => received.length === 2);
    assert.equal(received[1].sessionId, received[0].sessionId);
    assert.match(received[1].content[0].text, /同一任务的重试/);
    assert.equal(host.created, 1);
    assert.equal(service.require(task.id).stage, 'dispatch');
    gate.resolve({accepted:false});
    const rejected = await until(() => {
      const current = service.require(task.id);
      return current.status === 'failed' && !service.active.has(task.id) && current;
    });
    assert.match(rejected.error, /宿主会话未接受指令/);
    assert.equal(rejected.nativeSessionId, failed.nativeSessionId);
  } finally {
    gate.resolve({accepted:false});
    await runtime.close();
    rmSync(dataDir, {recursive:true, force:true});
  }
});

async function verifyNativeQueuedRetry(legacyDraft) {
  const dataDir = mkdtempSync(resolve(tmpdir(), 'queued-native-retry-'));
  const fixture = cliFixture(), host = mockHost();
  const payload = { report: '日报验收正文', facts: [first] };
  const runtime = await runtimeFor(dataDir, fixture, host, new Map(), new Set());
  const service = runtime.service, store = service.store;
  const initialSubmission = Promise.withResolvers();
  const allowReport = Promise.withResolvers();
  let restored = false, reportAttempts = 0, meta;
  service.notifications = { send: async () => {}, close: async () => {} };
  const documents = fixture.adapter;
  const create = documents.create.bind(documents);
  documents.create = async (app, folder, ...args) => {
    if (folder === 'daily-folder') {
      reportAttempts++;
      if (!restored) throw Object.assign(new ServiceError(428, '请恢复原飞书账号的授权后重试保存'), { definitelyRejected: true });
      await allowReport.promise;
    }
    return create(app, folder, ...args);
  };
  host.sessionController.prompt = async request => {
    host.emit(request.sessionId, 'turn/start');
    const task = store.list().find(candidate => candidate.nativeSessionId === request.sessionId);
    meta = store.terminal(task.terminalId);
    try { initialSubmission.resolve(await runClient(meta, payload)); }
    catch (error) { initialSubmission.reject(error); }
    return { accepted: true };
  };
  try {
    const task = await createTask(runtime, '原生重试验收', 'daily');
    assert.deepEqual(await initialSubmission.promise, { accepted: true });
    const failed = await until(() => {
      const current = service.require(task.id);
      return current.status === 'failed' && !service.active.has(task.id) && current;
    });
    const events = [];
    service.bus.on(task.id, event => events.push(event));
    const completedCompany = store.saveJobs(task.id).find(job => job.role === 'company');
    assert.equal(completedCompany.status, 'done');
    assert.equal(reportAttempts, 1);
    assert.equal(failed.queuedSave.turnSequence, store.terminal(meta.id).turnSequence);
    if (legacyDraft) {
      delete failed.queuedSave.turnSequence;
      store.save(failed);
    }
    restored = true;

    // Delayed duplicate requests from the same turn must not restart a failed save.
    assert.deepEqual(await runClient(meta, payload), { accepted: true });
    assert.equal(service.require(task.id).status, 'failed');
    host.emit(meta.sessionId, 'turn/end', { kind: 'error' });
    assert.deepEqual(await runClient(meta, payload), { accepted: true });
    assert.equal(service.require(task.id).status, 'failed');

    host.emit(meta.sessionId, 'turn/start');
    await assert.rejects(runClient(meta, { ...payload, report: '不应覆盖原草稿' }), /本轮已提交另一份增量/);
    assert.equal(service.require(task.id).status, 'failed');
    assert.deepEqual(await runClient(meta, payload), { accepted: true });
    assert.deepEqual(await runClient(meta, payload), { accepted: true });
    host.emit(meta.sessionId, 'turn/end', { kind: 'completed' });
    assert.equal(service.require(task.id).status, 'running', '仅接收重试，未核对飞书结果前不能显示完成');
    allowReport.resolve();

    const ready = await until(() => {
      const current = service.require(task.id);
      return current.status === 'ready' && current;
    });
    assert.equal(ready.stage, 'done');
    assert.equal(ready.error, null);
    assert.equal(ready.publication.status, 'published');
    assert.ok(ready.publication.url);
    assert.equal(ready.queuedSave.url, failed.queuedSave.url);
    assert.deepEqual(store.saveJobs(task.id).find(job => job.role === 'company'), completedCompany);
    assert.equal(fixture.writes.filter(write => write.id === 'one').length, 1);
    assert.equal(reportAttempts, 2);
    assert.equal(host.created, 1);
    assert.ok(events.some(event => event.type === 'state' && event.data.status === 'ready'));
    const cards = await (await fetch(runtime.url + '/api/briefings?kind=daily')).json();
    assert.equal(cards.items.find(item => item.id === task.id).status, 'ready');
  } finally {
    allowReport.resolve();
    await runtime.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

test('原生会话重试恢复已接收但保存失败的日报，不重复写入已完成文档', () => verifyNativeQueuedRetry(false));
test('没有轮次序号的旧版保存草稿也可随原生会话重试恢复', () => verifyNativeQueuedRetry(true));

test('首次建档回包丢失时复用唯一公司文档，同事实键的不同表述不重复写入', async () => {
  const dataDir = mkdtempSync(resolve(tmpdir(), 'queued-company-create-'));
  const fixture = cliFixture(), host = mockHost(), ended = new Set();
  fixture.docs.delete(url('one'));
  fixture.afterCreate(async doc => {
    if (doc.title === nameA) throw Object.assign(new Error('remote response lost'), { code: 'ECONNRESET' });
  });
  const payloads = new Map([
    ['初次建档', { facts: [first] }],
    ['再次更新', { facts: [{ ...first, text: '第二次芯片流片已由后摩智能完成' }] }],
  ]);
  const runtime = await runtimeFor(dataDir, fixture, host, payloads, ended);
  try {
    const key = libraryKey(root, app);
    const original = runtime.service.store.setting(key);
    runtime.service.store.saveSetting(key, { ...original, companies: original.companies.filter(c => c.name !== nameA) });
    const a = await createTask(runtime, '初次建档');
    await until(() => [...fixture.docs.values()].some(doc => doc.title === nameA));
    const b = await createTask(runtime, '再次更新');
    // The queue can finish before the fake host exits its submission process.
    // Observe both milestones without assuming which one the runner sees first.
    await until(() => [a, b].every(task => runtime.service.require(task.id).status === 'ready' && ended.has(task.id)));
    const documents = [...fixture.docs.values()].filter(doc => doc.title === nameA);
    assert.equal(documents.length, 1);
    assert.equal(fixture.writes.filter(write => write.id === documents[0].id).length, 1);
    assert.ok(documents[0].content.includes(firstText));
    assert.equal(runtime.service.require(a.id).publication.url, runtime.service.require(b.id).publication.url);
  } finally {
    await runtime.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('公司正文完成后仍等待本任务报告，所有交付写完才写公司索引', async () => {
  const dataDir = mkdtempSync(resolve(tmpdir(), 'queued-index-last-'));
  const fixture = cliFixture(), host = mockHost(), ended = new Set();
  const payloads = new Map([['日报 · 索引最后', { report: '日报验收正文', facts: [first, other] }]]);
  let release;
  const held = new Promise(resolve => { release = resolve; });
  fixture.beforeReport(() => held);
  const runtime = await runtimeFor(dataDir, fixture, host, payloads, ended);
  try {
    const task = await createTask(runtime, '索引最后', 'daily');
    await until(() => runtime.service.store.saveJobs(task.id).filter(job => job.role === 'company' && job.status === 'done').length === 2 && ended.has(task.id));
    assert.ok(runtime.service.store.saveJobs(task.id).filter(job => job.role === 'companyIndex').every(job => job.status === 'pending'));
    assert.ok(![...fixture.docs.values()].some(doc => doc.title === '公司索引'));
    release();
    await until(() => runtime.service.require(task.id).status === 'ready');
    const index = [...fixture.docs.values()].find(doc => doc.title === '公司索引');
    assert.deepEqual(parseLibraryManifest(plainXml(index.content)).map(entry => entry.name).sort(), [nameA, nameB].sort());
  } finally {
    release();
    await runtime.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
