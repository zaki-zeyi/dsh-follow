import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { briefingKey, previousScheduleRun } from '../server/briefings.mjs';
import { library, libraryKey, parseLibraryManifest } from '../server/industry.mjs';
import { QueuedSaveDocuments, plainXml } from '../server/queued-save-documents.mjs';
import { QueuedSaves } from '../server/queued-saves.mjs';
import { queuedSavePrompt } from '../server/queued-save-prompt.mjs';
import { Store } from '../server/store.mjs';
import { ServiceError } from '../server/service-error.mjs';
import { modelIssue } from '../server/native-model-failure.mjs';
import { startRuntime } from './fixtures/legacy-runtime.mjs';
import { defaultDigestPrompt } from '../server/topic-digest.mjs';
import { topicTask, topicDocumentKey, topicFolderKey, topicScope, topicScheduleRequestKey, topicScheduleDate } from '../server/topics.mjs';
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
  const trashCalls = [];
  const removeDraft = token => {
    const doc = docs.get(url(token));
    assert.equal(doc?.folder, '');
    assert.match(doc.title, /^行研保存草稿 /);
    docs.delete(url(token));
  };
  let trashResponse = async args => {
    removeDraft(args[args.indexOf('--file-token') + 1]);
    return { ok: true, data: { deleted: true } };
  };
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
  return { docs, writes, adapter, seed, trashCalls, removeDraft, get maximumReports() { return maximumReports; },
    afterUpdate: fn => { afterUpdate = fn; },
    trashResponse: fn => { trashResponse = fn; },
    async trash(args, application) {
      assert.deepEqual(application, app);
      assert.equal(args[args.indexOf('--as') + 1], 'user');
      if (args.includes('+delete')) {
        assert.ok(args.includes('--yes'));
        assert.equal(args[args.indexOf('--type') + 1], 'docx');
      }
      trashCalls.push(args);
      return trashResponse(args);
    },
    beforeReport: fn => { beforeReport = fn; }, afterCreate: fn => { afterCreate = fn; } };
}

function runClient(meta, payload) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [meta.queuedSavePath, meta.queuedSaveConfig], (error, stdout, stderr) => {
      if (error) reject(new Error(stderr || error.message));
      else resolve(JSON.parse(stdout));
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

function createTask(runtime, topic, kind, window = { start: '2026-11-20T00:00:00Z', end: '2026-11-21T00:00:00Z', display: '测试区间' }) {
  return runtime.service.createAuthorized({
    direction: kind ? (kind === 'daily' ? '日报' : '周报') + ' · ' + topic : topic,
    sources: '来源',
    prompt: '测试交付持久化任务 ' + topic,
    ...(kind ? { briefing: { kind, companies: [nameA, nameB], dimensions: ['技术路线'], sources: ['来源'],
      requirements: '', window } }
      : { industry: { companies: [nameA, nameB], dimensions: ['技术路线'], sources: ['来源'], requirements: '' } }),
  });
}

async function runtimeFor(dataDir, fixture, host, payloads, ended) {
  const binding = { applicationSnapshot: () => app, requireBound: async () => ({ openId: app.ownerOpenId }), json: fixture.trash, close() {} };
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
  const fresh = task('主题追踪', {topicFolderToken:'NewTopic', topicDailyFolderToken:'NewDaily'});
  const legacy = task('专题调研', {topicFolderToken:'OldTopic', topicDailyFolderToken:'OldDaily', topicTotalUrl:url('oldTotal')});
  const flat = task('专题调研库', {reportFolderToken:'FlatArchive', url:url('flatTotal')});
  const jobs = candidate => queue.plan(candidate,{facts:[]});
  const initial = {...fresh, ...topicTask(research)};
  assert.equal(jobs(initial)[0].title,'测试历史专题主题追踪初始总报');
  for (const [candidate, parent] of [[fresh,'NewDaily'], [legacy,'OldDaily'], [flat,'FlatDaily']]) {
    if (candidate === flat) {
      assert.equal(flat.topic.workflowVersion,468);
      flat.publication = {topicDailyFolderToken:parent};
    }
    assert.deepEqual(jobs(candidate).map(job => [job.role,job.parent,job.url]), [['report',parent,undefined]]);
    const prompt = queuedSavePrompt(candidate,{queuedSavePath:'save.mjs',queuedSaveConfig:'save.json'});
    assert.match(prompt,/不创建或修改初始总报/);
    assert.doesNotMatch(prompt,/用于合并总报|工作台不另建日报/);
  }
});

test('PRD 6282 digest creation shares readiness, fixed template and the retry session', async () => {
  const dataDir = mkdtempSync(resolve(tmpdir(), 'digest-native-'));
  const fixture = cliFixture(), host = mockHost(), notices = [];
  const appId = 'cli_digest';
  let directoryReadError, waitBeforeTurn;
  const retryGate = Promise.withResolvers();
  const binding = { applicationSnapshot: () => app, requireBound: async () => ({ openId:app.ownerOpenId, appId }), close() {},
    async json(args, application) {
      if (args[0] === 'auth') return { appId, identities:{user:{openId:app.ownerOpenId,available:true,verified:true},bot:{available:true,verified:true}} };
      if (args[0] === 'drive') return fixture.trash(args, application);
      notices.push(args);
      return {ok:true};
    } };
  const directories = { async folder(_, parent, name) {
    if (parent === root.folderToken && name === '主题追踪') return 'topics-folder';
    if (parent === 'topics-folder' && name === '汇总日报') return 'digest-folder';
    throw new Error('unexpected folder');
  }, async list(_, parent) {
    if (directoryReadError) throw directoryReadError;
    if (parent === root.folderToken) return [{type:'folder',name:'主题追踪',token:'topics-folder'}];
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
    const retry = () => request('/retry-failed-dailies', 'POST', {scope});
    const card = async () => (await fetch(topicsApi)).json();
    const prompt = '请先比较两项结论，再聚合全部专题日报摘要。';
    assert.equal((await card()).digestPrompt, defaultDigestPrompt);
    assert.equal((await createDigest('other-scope')).status,409);
    assert.equal((await request('/digest/settings', 'PUT', {scope,prompt})).status,400);
    const initialSettings = await card();
    assert.equal(initialSettings.digestPrompt,defaultDigestPrompt);
    assert.equal(initialSettings.digestRequirements,'');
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
        const report = current.topicDigest.readable ? summary + '\n核对原日报的摘要。' : summary;
        assert.deepEqual(await runClient(meta, {report}), {accepted:true});
        assert.deepEqual(await runClient(meta, {report}), {accepted:true});
        host.emit(request.sessionId, 'turn/end', {kind:'completed'});
      }
      return {accepted:true};
    };
    const inspections = service.scheduledRecovery;
    inspections.now = () => now;
    inspections.nextInspection = now + 300_000;
    assert.equal((await generate(prompt)).status,202);
    const failed = await until(() => store.list().find(candidate => candidate.topicDigest && candidate.status === 'failed' && !service.active.has(candidate.id)));
    assert.ok(prompts[0].text.startsWith(prompt));
    const requirements = '供下次自动汇总使用的新默认提示词。';
    const configuredPrompt = defaultDigestPrompt + '\n\n【其他要求】\n' + requirements;
    const saveRequirements = (scope, value) => request('/digest/settings', 'PUT', {scope, requirements:value});
    assert.equal((await saveRequirements('outdated-scope', requirements)).status,409);
    assert.equal((await saveRequirements(scope, 'x'.repeat(2001))).status,400);
    assert.deepEqual(await (await saveRequirements(scope, '  ')).json(), {requirements:'',prompt:defaultDigestPrompt});
    assert.deepEqual(await (await saveRequirements(scope, requirements)).json(), {requirements,prompt:configuredPrompt});
    assert.equal((await card()).digestRequirements,requirements);
    assert.equal(host.created, 1);
    now += 299_999;
    await digest.tick();
    await inspections.tick();
    assert.equal(prompts.length,1);
    now += 1;
    await inspections.tick();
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
    store.save({ ...task, status:'failed', publication:{status:'failed'}, runs:[] });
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
    const draftUrl = store.get(failed.id).queuedSave.url;
    assert.ok(fixture.docs.has(draftUrl), 'an unverified archive must keep its retry draft');
    assert.equal(fixture.trashCalls.length, 0);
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
    await until(() => !fixture.docs.has(draftUrl));
    assert.equal(fixture.trashCalls.length, 1);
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
      assert.equal(created.prompt,configuredPrompt);
      assert.equal(created.topicDigest.numberedHeadings,true);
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
    const dailyList = await (await fetch(runtime.url + '/api/briefings?kind=daily')).json();
    const dailyCard = dailyList.items.find(item => item.id === daily.id);
    assert.equal(dailyCard.dailySave.saved, true);
    assert.match(dailyCard.dailySave.detail, /公司档案/);
    assert.equal(dailyCard.queuedSave, undefined);
    const dailyDraft = runtime.service.require(daily.id).queuedSave.url;
    assert.ok(fixture.docs.has(dailyDraft), 'the report alone is not enough while its index or facts are pending');
    const weeklySaved = runtime.service.require(weekly.id);
    await until(() => !fixture.docs.has(weeklySaved.queuedSave.url));
    assert.ok(fixture.docs.has(weeklySaved.publication.url));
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

test('准备保存目录期间换绑飞书账号，不会创建归属错误的草稿', async () => {
  const store = new Store(':memory:');
  let openId = app.ownerOpenId, creates = 0;
  const queue = new QueuedSaves({ store, binding: { requireBound: async () => ({ openId }) },
    directories: { async prepare() { openId = 'ou_other'; } },
  }, { async create() { creates++; } });
  queue.assertSubmission = () => {};
  queue.plan = () => [];
  try {
    await assert.rejects(queue.accept({ id: 'save-task', feishuApp: app }, {}, { requestId: 'save-request' }),
      /请恢复创建草稿时的飞书账号/);
    assert.equal(creates, 0);
    assert.equal(store.setting('save-stage:save-request'), null);
  } finally { await queue.close(); store.close(); }
});

test('草稿清理不会将同一文档的知识库别名当成不同的正式报告', async () => {
  const store = new Store(':memory:');
  const wikiUrl = 'https://example.feishu.cn/wiki/FinalAlias';
  let reads = 0, deletes = 0;
  const queue = new QueuedSaves({ store, binding: {
    requireBound: async () => ({ openId: app.ownerOpenId }),
    json: async () => { deletes++; return { ok: true, data: { deleted: true } }; },
  } }, { async read(application, url) {
    assert.deepEqual(application, app);
    assert.equal(url, wikiUrl);
    reads++;
    return { id: 'draftDoc' };
  } });
  try {
    queue.scheduleDraftCleanup({ id: 'save-task', feishuApp: app, publication: { url: wikiUrl },
      queuedSave: { requestId: 'save-request', url: url('draftDoc'), ownerOpenId: app.ownerOpenId } });
    const { key } = store.nextDraftCleanup(Date.now());
    await until(() => !store.setting(key));
    assert.equal(reads, 1);
    assert.equal(deletes, 0);
    assert.equal(store.setting(key), null);
  } finally { await queue.close(); store.close(); }
});

test('草稿已从飞书删除但响应丢失时，续查不会无限重试', async () => {
  const store = new Store(':memory:');
  const queue = new QueuedSaves({ store, binding: {
    requireBound: async () => ({ openId: app.ownerOpenId }),
    async json() { throw Object.assign(new Error('Feishu CLI error'), {
      stderr: JSON.stringify({ ok: false, error: { code: 1061007 } }),
    }); },
  } }, {});
  try {
    queue.scheduleDraftCleanup({ id: 'save-task', feishuApp: app, publication: { url: url('finalDoc') },
      queuedSave: { requestId: 'save-request', url: url('draftDoc'), ownerOpenId: app.ownerOpenId } });
    const { key } = store.nextDraftCleanup(Date.now());
    await until(() => !store.setting(key));
    assert.equal(store.setting(key), null);
  } finally { await queue.close(); store.close(); }
});

test('草稿清理使用原飞书账号，重启后继续核对云端删除任务，不重复发布', async () => {
  const dataDir = mkdtempSync(resolve(tmpdir(), 'queued-draft-cleanup-'));
  const fixture = cliFixture(), host = mockHost(), ended = new Set();
  const payloads = new Map([['日报 · 清理续跑', { report: '正式报告保留', noUpdates: true }]]);
  const publish = Promise.withResolvers();
  let reportStarted = false;
  fixture.beforeReport(() => { reportStarted = true; return publish.promise; });
  fixture.seed('untracked', '行研保存草稿 其他任务', '', '<p>未纳入本次清理</p>');
  let runtime = await runtimeFor(dataDir, fixture, host, payloads, ended);
  try {
    const task = await createTask(runtime, '清理续跑', 'daily');
    await until(() => reportStarted);
    const { url: draftUrl, requestId } = runtime.service.require(task.id).queuedSave;
    const key = 'save-draft-cleanup:' + requestId;
    const requireBound = runtime.service.binding.requireBound;
    runtime.service.binding.requireBound = async () => ({ openId: 'ou_other' });
    publish.resolve();
    const ready = await until(() => {
      const current = runtime.service.require(task.id);
      return current.status === 'ready' && current;
    });
    await until(() => runtime.service.store.setting(key)?.attempt);
    assert.ok(fixture.docs.has(draftUrl));
    assert.equal(fixture.trashCalls.length, 0);
    assert.ok(fixture.docs.has(ready.publication.url));

    runtime.service.binding.requireBound = requireBound;
    fixture.trashResponse(async args => {
      assert.equal(args[args.indexOf('--file-token') + 1], draftUrl.split('/').pop());
      return { ok: true, data: { ready: false, task_id: 'cleanup-job' } };
    });
    await until(() => runtime.service.store.setting(key)?.target.taskId === 'cleanup-job');
    await runtime.close();
    assert.ok(fixture.docs.has(draftUrl));
    fixture.trashResponse(async args => {
      assert.equal(args[args.indexOf('--task-id') + 1], 'cleanup-job');
      fixture.removeDraft(draftUrl.split('/').pop());
      return { ok: true, data: { ready: true, status: 'success' } };
    });
    runtime = await runtimeFor(dataDir, fixture, host, payloads, ended);
    await until(() => !runtime.service.store.setting(key));
    assert.equal(fixture.docs.has(draftUrl), false);
    assert.ok(fixture.docs.has(url('untracked')));
    assert.equal(fixture.docs.get(ready.publication.url).content, '正式报告保留');
    assert.equal(runtime.service.require(task.id).publication.url, ready.publication.url);
    assert.equal(host.created, 1);
    assert.deepEqual(fixture.trashCalls.map(args => args[1]), ['+delete', '+task_result']);
  } finally {
    publish.resolve();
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
      if (!restored) throw Object.assign(new ServiceError(400, '请修正保存请求后重试保存'), { definitelyRejected: true });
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
    assert.ok(fixture.docs.has(failed.queuedSave.url));
    assert.equal(fixture.trashCalls.length, 0);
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
    await until(() => !fixture.docs.has(ready.queuedSave.url));
    assert.ok(fixture.docs.has(ready.publication.url));
    assert.deepEqual(await runClient(meta, payload), { accepted: true });
    assert.equal(fixture.trashCalls.length, 1);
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
    const notified = [];
    runtime.service.wechatNotifications = { report: async (_, docs) => notified.push(...docs) };
    const a = await createTask(runtime, '初次建档');
    await until(() => [...fixture.docs.values()].some(doc => doc.title === nameA));
    const b = await createTask(runtime, '再次更新');
    await until(() => [a, b].every(task => runtime.service.require(task.id).status === 'ready'));
    assert.ok(ended.has(a.id) && ended.has(b.id));
    const documents = [...fixture.docs.values()].filter(doc => doc.title === nameA);
    assert.equal(documents.length, 1);
    assert.equal(fixture.writes.filter(write => write.id === documents[0].id).length, 1);
    assert.deepEqual(notified.map(doc => doc.url), [runtime.service.require(a.id).publication.url]);
    assert.deepEqual(runtime.service.require(b.id).newReportUrls, []);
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

test('日报未交付时自动复用原会话和提交键，明确无更新可完成交付', async () => {
  const dataDir = mkdtempSync(resolve(tmpdir(), 'supplement-'));
  const host = mockHost(), fixture = cliFixture();
  const runtime = await runtimeFor(dataDir, fixture, host, new Map(), new Set());
  const seen = [];
  host.sessionController.prompt = async request => {
    const task = runtime.service.store.list().find(t => t.nativeSessionId === request.sessionId);
    const meta = runtime.service.store.terminal(task.terminalId);
    seen.push([request.sessionId,meta.deliveryRequestId]);
    host.emit(request.sessionId,'turn/start');
    if (seen.length === 2) {
      assert.match(request.content[0].text,/不重新调研/);
      // The host may close the turn while Feishu is still creating the draft.
      const docs = runtime.service.queuedSaves.documents;
      const create = docs.create.bind(docs);
      docs.create = async (...args) => {
        docs.create = create;
        host.emit(request.sessionId,'turn/end',{kind:'completed'});
        return create(...args);
      };
      assert.deepEqual(await runClient(meta,{noUpdates:true}),{accepted:true});
    } else host.emit(request.sessionId,'turn/end',{kind:'completed'});
    return {accepted:true};
  };
  try {
    const t = await createTask(runtime,'补交','daily');
    await until(()=>runtime.service.require(t.id).status==='ready',10000);
    assert.equal(seen.length,2);
    assert.deepEqual(seen[1],seen[0]);
    assert.equal(runtime.service.require(t.id).publication.noUpdates,true);
    assert.equal(runtime.service.require(t.id).runs.length,1);
  } finally { await runtime.close(); rmSync(dataDir,{recursive:true,force:true}); }
});

test('周报重启后等待原账号恢复，复用任务和会话，手动取消不再恢复', async () => {
  const dataDir = mkdtempSync(resolve(tmpdir(),'restart-weekly-'));
  const fixture = cliFixture(), host = mockHost(), calls=[];
  let runtime = await runtimeFor(dataDir,fixture,host,new Map(),new Set());
  try {
    const {service:s} = runtime;
    const plan = { enabled:true,kind:'weekly',time:'09:00',weekday:5,activatedAt:'2026-11-01T00:00:00Z',
      research:{companies:[nameA],dimensions:['技术路线'],sources:['来源'],requirements:''} };
    s.store.saveSetting('briefing-schedule',{plans:{weekly:plan}});
    host.sessionController.prompt = async req => {
      calls.push(req.sessionId); host.emit(req.sessionId,'turn/start'); return {accepted:true};
    };
    const t = await s.briefingSchedules.trigger('weekly',{scheduledFor:previousScheduleRun(plan)});
    await until(()=>calls.length===1);
    await runtime.close();
    const store = new Store(resolve(dataDir,'research.sqlite'));
    assert.equal(store.get(t.id).resumeReason,'restart');
    store.close();
    const binding = { applicationSnapshot:()=>app, async requireBound(){throw new ServiceError(428,'授权过期');}, close(){} };
    runtime = await startRuntime({dataDir,port:0,env:{RESEARCH_MODE:'native'},host,binding,
      directories:{prepare:async()=>{}},queuedDocuments:fixture.adapter});
    const service=runtime.service;
    await service.scheduledRecovery.tick();
    binding.requireBound=async()=>({openId:'ou_other'});
    await service.scheduledRecovery.tick();
    assert.equal(calls.length,1);
    binding.requireBound=async()=>({openId:app.ownerOpenId});
    await Promise.all([service.scheduledRecovery.tick(),service.scheduledRecovery.tick()]);
    await until(()=>calls.length===2);
    assert.equal(calls[0],calls[1]);
    assert.equal(service.store.list().length,1);
    service.cancel(t.id);
    await until(()=>!service.active.has(t.id));
    service.recover();
    await service.scheduledRecovery.tick();
    assert.equal(service.require(t.id).status,'interrupted');
    assert.equal(calls.length,2);
  } finally {await runtime.close(); rmSync(dataDir,{recursive:true,force:true});}
});

for (const [code, message, expected, fresh] of [
  ['FORBIDDEN', '403 预扣费额度失败 private', /模型额度不足/, true],
  ['INVALID_REQUEST', '400 private', /INVALID_REQUEST/, true],
  ['PI_AI_ERROR', 'Provider finish_reason: content_filter', /内容过滤/, true],
  ['PI_AI_ERROR', 'private', /PI_AI_ERROR/, true],
  ['TRANSPORT', 'private', /未收到可保存/, false],
]) test('调研失败后按保存状态重试 ' + expected, async () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'model-retry-')), host = mockHost();
  const runtime = await runtimeFor(dir, cliFixture(), host, new Map(), new Set());
  const { service } = runtime;
  const seen = [];
  host.sessionController.prompt = async request => {
    seen.push(request.sessionId);
    host.emit(request.sessionId, 'turn/start');
    if (seen.length === 1) host.emit(request.sessionId, 'turn/end', {kind:'error',error:{code,message}});
    return {accepted:true};
  };
  try {
    const task = await createTask(runtime, '验证会话切换', 'daily');
    await until(() => service.require(task.id).status === 'failed' && !service.active.has(task.id));
    const failed = service.require(task.id), old = service.store.terminal(failed.terminalId);
    assert.match(failed.error, expected);
    assert.doesNotMatch(JSON.stringify([failed, old]), /private/);
    if (fresh) {
      const key = 'save-stage:' + old.deliveryRequestId;
      service.store.saveSetting(key, { digest: 'pending' });
      assert.equal(modelIssue(service.store, failed, old).fresh, false);
      service.store.deleteSetting(key);
      assert.equal(modelIssue(service.store, {...failed, queuedSave:{requestId:old.deliveryRequestId}}, old), undefined);
      failed.error = '本轮会话已结束，但平台未收到可保存的增量，请在工作台重试';
      service.store.save(failed);
      service.recover();
      assert.match(service.require(task.id).error, expected);
    }
    service.retry(task.id, 'research');
    await until(() => seen.length === 2);
    const retry = service.require(task.id), current = service.store.terminal(retry.terminalId);
    assert.equal(seen[0] !== seen[1], fresh);
    assert.equal(retry.nativeSessionId, seen[1]);
    assert.deepEqual(retry.runs.map(run => run.sessionId), seen);
    assert.deepEqual(retry.briefing.window, task.briefing.window);
    assert.notEqual(current.deliveryRequestId, old.deliveryRequestId);
    if (fresh) host.emit(seen[0], 'turn/start');
    await assert.rejects(runClient(old, {noUpdates:true}));
    assert.deepEqual(await runClient(current, {noUpdates:true}), {accepted:true});
    host.emit(seen[1], 'turn/end', {kind:'completed'});
    await until(() => service.require(task.id).status === 'ready', 10000);
    assert.equal(service.require(task.id).runs.length, 2);
  } finally { await runtime.close(); rmSync(dir, {recursive:true,force:true}); }
});

test('专题日报连续遇到参数错误和内容过滤时保留原日期，只有工作台重试才更换会话', async () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'topic-model-retry-')), host = mockHost();
  const runtime = await runtimeFor(dir, cliFixture(), host, new Map(), new Set());
  const { service } = runtime;
  const requests = [];
  host.sessionController.prompt = async request => {
    requests.push(request);
    host.emit(request.sessionId, 'turn/start');
    const error = requests.length === 1 ? {code:'INVALID_REQUEST'} :
      {code:'PI_AI_ERROR',message:'Provider finish_reason: content_filter'};
    host.emit(request.sessionId, 'turn/end', {kind:'error',error});
    return {accepted:true};
  };
  try {
    const input = topicTask({question:'测试专题',sources:['全网查询']}, new Date('2026-12-15T02:00:00Z'));
    const task = await service.createAuthorized(input);
    const failed = () => until(() => service.require(task.id).status === 'failed' && !service.active.has(task.id));
    await failed();
    assert.match(service.require(task.id).error, /INVALID_REQUEST/);
    service.retry(task.id, 'research');
    await failed();
    const result = service.require(task.id);
    assert.match(result.error, /content_filter/);
    assert.deepEqual(result.topic.window, task.topic.window);
    assert.equal(result.prompt, input.prompt);
    assert.equal(requests.length, 2);
    assert.notEqual(requests[0].sessionId, requests[1].sessionId);
    assert.equal(host.permissions.length, 2);
    assert.equal(result.queuedSave, undefined);
  } finally { await runtime.close(); rmSync(dir, {recursive:true,force:true}); }
});

test('PRD10545 公司日报按失败后 5、15、30 分钟重试，自动重试跨重启最多三次，失败通知独立去重', async () => {
  const dir = mkdtempSync(resolve(tmpdir(),'daily-inspection-')), host = mockHost(), fixture = cliFixture();
  const midnight = Date.parse(topicScheduleDate(new Date()) + 'T00:00:00+08:00');
  let runtime, now = midnight + 12 * 3600000;
  const sessions = [], alerts = [];
  const open = async () => {
    runtime = await runtimeFor(dir,fixture,host,new Map(),new Set());
    const { service:s } = runtime;
    s.scheduledRecovery.now = () => now;
    s.workbenchModels.guard.now = () => now;
    s.scheduledRecovery.nextInspection = now + 300000;
    s.binding.json = async args => {
      if (args[0] === 'auth') return { identities:{
        user:{available:true,verified:true,openId:app.ownerOpenId},bot:{available:true,verified:true}} };
      alerts.push(args);
      return {ok:alerts.length > 1};
    };
    host.sessionController.prompt = async ({sessionId}) => {
      sessions.push(sessionId);
      host.emit(sessionId,'turn/start');
      host.emit(sessionId,'turn/end',{kind:'error',error:{code:sessions.length === 1 ? 'INVALID_REQUEST' : 'TRANSPORT'}});
      return {accepted:true};
    };
  };
  const advance = async ms => {
    now += ms;
    const recovery = runtime.service.scheduledRecovery;
    await Promise.all([recovery.tick(),recovery.tick()]);
    while (recovery.running) await recovery.running;
  };
  try {
    await open();
    const {id} = await createTask(runtime,'自动巡检','daily',{
      start:new Date(midnight-86400000).toISOString(),end:new Date(midnight).toISOString(),display:'测试区间',
    });
    const failed = () => until(() => runtime.service.require(id).status === 'failed' && !runtime.service.active.has(id));
    await failed();
    await advance(299999);
    assert.equal(sessions.length,1);
    await advance(1);
    await failed();
    assert.equal(sessions.length,2);
    assert.notEqual(sessions[0],sessions[1]);
    await runtime.close();
    await open();
    for (const n of [2,3]) {
      await advance((n===2 ? 15 : 30)*60000);
      await failed();
      assert.equal(runtime.service.require(id).dailyRecovery.attempts,n);
      assert.equal(runtime.service.workbenchModels.guard.state().pause?.retryAt,now+(n===2?5:15)*60000);
      assert.equal(sessions[n],sessions[1]);
    }
    for (let i=0;i<3;i++) await advance(300000);
    assert.equal(sessions.length,4);
    assert.equal(alerts.length,2);
    assert.deepEqual(alerts[0],alerts[1]);
    assert.notEqual(alerts[0].at(-1),id);
    assert.ok(alerts[0].includes(app.ownerOpenId));
    assert.match(alerts[0][alerts[0].indexOf('--text')+1],/公司日报.*测试区间.*3 次.*手动重试/);
    assert.equal(runtime.service.require(id).dailyRecovery.notified,true);
  } finally { await runtime.close(); rmSync(dir,{recursive:true,force:true}); }
});

test('PRD10545 升级恢复旧平铺保存队列时，复用草稿，原总报不写入', async t => {
  const store = new Store(':memory:');
  t.after(()=>store.close());
  const input = topicTask({question:'历史平铺专题',sources:['全网']},new Date('2026-12-15T02:00:00Z'));
  delete input.topic.workflowVersion;
  delete input.topic.storageRoot;
  const task = {...input,id:'flat',feishuApp:app,feishuRoot:root,createdAt:new Date().toISOString(),
    status:'running',stage:'waiting_save',queuedSave:{ownerOpenId:app.ownerOpenId},
    publication:{status:'publishing',url:url('Original'),reportFolderToken:'Shared'}};
  store.save(task);
  const queue = new QueuedSaves({
    store, save:task=>store.save(task), require:id=>store.get(id),
    binding:{requireBound:async()=>({openId:app.ownerOpenId})},
    cloudWrites:{completedOperations:()=>[]},
    directories:{prepare:async task=>{
      store.saveSetting(topicFolderKey(task),{...store.setting(topicFolderKey(task)),
        topicsFolderToken:'Shared',folderToken:'Nested',dailyFolderToken:'Daily'});
    }}
  },{});
  queue.readDraft=async()=>({facts:[],report:'日报正文'});
  const old={taskId:task.id,id:'oldJob',role:'topicTotal',status:'pending',parent:'Shared',url:url('Original')};
  store.putSaveJob(old);
  await queue.run(old,task);
  assert.equal(store.setting(topicDocumentKey(task)).url,url('Original'));
  assert.deepEqual(store.saveJobs(task.id).map(j=>[j.role,j.status,j.parent,j.url]),[
    ['topicTotal','skipped','Shared',url('Original')],['report','pending','Daily',null]]);
  assert.equal(store.get(task.id).publication.url,null);
});

test('后台授权暂停不消耗保存重试次数，授权恢复后继续原作业', async t=>{
  const store=new Store(':memory:');
  t.after(()=>store.close());
  const task={id:'waiting-auth',status:'running',stage:'saving',createdAt:new Date().toISOString(),
    publication:{status:'publishing'},queuedSave:{ownerOpenId:'ou_one'},feishuApp:app,feishuRoot:root};
  store.save(task);
  let paused=false, calls=0, writes=0;
  const binding={
    backgroundPaused:()=>paused,
    async requireBound(application, options){
      calls++;
      assert.equal(options.background,true);
      if (calls===1) { paused=true; throw new ServiceError(428,'需重新授权'); }
      return {openId:'ou_one'};
    },
  };
  const service={binding,store,cloudWrites:{completedOperations:()=>[]},require:id=>store.get(id),save:task=>store.save(task)};
  const queue=new QueuedSaves(service,{});
  queue.readDraft=async()=>({});
  queue.write=async job=>{assert.equal(job.id,'same-job');writes++;return {};};
  queue.recordProgress=()=>{};
  queue.finish=()=>{};
  store.putSaveJob({taskId:task.id,id:'same-job',role:'report',status:'pending'});
  queue.pump();
  await until(()=>!queue.running.size);
  assert.equal(store.saveJobs()[0].status,'pending');
  assert.equal(store.saveJobs()[0].attempt,undefined);
  queue.pump();queue.pump();
  assert.equal(calls,1);
  assert.equal(writes,0);
  paused=false;
  queue.pump();
  await until(()=>!queue.running.size);
  assert.equal(writes,1);
  assert.equal(store.saveJobs(task.id)[0].status,'done');
  await queue.close();
});

test('保存中断网或失去授权后继续同一保存作业，保留已经使用的次数', async t=>{
  const store=new Store(':memory:');
  t.after(()=>store.close());
  const task={id:'paused-write',status:'running',stage:'saving',createdAt:new Date().toISOString(),
    publication:{status:'publishing'},queuedSave:{ownerOpenId:'ou_one'},feishuApp:app,feishuRoot:root};
  store.save(task);
  const service={store,binding:{requireBound:async()=>({openId:'ou_one'})},cloudWrites:{completedOperations:()=>[]},
    require:id=>store.get(id),save:task=>store.save(task)};
  const queue=new QueuedSaves(service,{});
  queue.readDraft=async()=>({});
  queue.recordProgress=()=>{};
  queue.finish=()=>{};
  let issue;
  queue.write=async()=>{if(issue)throw issue;return {};};
  store.putSaveJob({taskId:task.id,id:'one',role:'report',status:'pending',attempt:2});
  for(const [expected,error] of [['network',Object.assign(Error(),{code:'ENETDOWN'})],
      ['authorization',new ServiceError(428,'请重新授权')],[undefined,null]]) {
    issue=error;
    await queue.run(store.saveJobs()[0],task);
    const job=store.saveJobs(task.id)[0];
    assert.equal(job.paused,expected);
    assert.equal(job.attempt,2);
    assert.equal(job.status,issue?'pending':'done');
  }
  await queue.close();
});

test('飞书返回创建编号但无链接，重启后按原目录和编号恢复，拒绝错误链接和同名替代',async t=>{
  const store=new Store(':memory:');
  t.after(()=>store.close());
  const docs=new QueuedSaveDocuments('fixture');
  let creates=0,files=[];
  docs.call=async()=>{creates++;return {document:{document_id:'knownDoc'}};};
  docs.files=async(_app,parent)=>{assert.equal(parent,'original');return files;};
  const job={id:'lookup',taskId:'task',role:'company',title:'file.md',unique:true,status:'running',parent:'original'};
  const load=()=>store.saveJobs('task')[0];
  const ensure=item=>{
    const queue=new QueuedSaves({store},docs);
    queue.check=()=>{};
    return queue.ensure(item,{feishuApp:app});
  };
  await assert.rejects(ensure(job),e=>e.diagnosticCause==='MISSING_URL');
  assert.equal(load().createResult,'missing_url');
  assert.equal(load().pendingCreateId,'knownDoc');
  files=[{type:'docx',token:'wrong',name:'file.md',url:url('wrong')}];
  await assert.rejects(ensure(load()),e=>e.saveStep==='create_check');
  files.push({type:'docx',token:'knownDoc',name:'renamed',url:url('wrong')});
  await assert.rejects(ensure(load()),e=>e.diagnosticCause==='MISSING_URL');
  files[1].url=url('knownDoc');
  assert.equal(await ensure(load()),url('knownDoc'));
  assert.deepEqual(load().lookup,{result:'by_id',count:1});
  assert.equal(load().pendingCreateId,undefined);
  assert.equal(creates,1);
  const lookup={};
  assert.equal(await docs.find(app,'original','file.md',{lookup}),url('wrong'));
  files.push({...files[0],url:url('copy')});
  await assert.rejects(docs.find(app,'original','file.md',{lookup}),{status:409});
  assert.deepEqual(lookup,{result:'multiple',count:2});
});
