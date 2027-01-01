import { ScheduledRecovery } from '../server/scheduled-recovery.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { cloudPublications } from '../server/cloud-publications.mjs';
import { createApp } from '../server/app.mjs';
import { queuedSavePrompt } from '../server/queued-save-prompt.mjs';
import { REPORT_FORMAT } from '../server/report-format.mjs';
import { Store } from '../server/store.mjs';
import { TopicDigest, defaultDigestPrompt } from '../server/topic-digest.mjs';
import { TopicSchedules } from '../server/topic-schedules.mjs';
import { topicScope, topicScheduleRequestKey, topicDeletionKey, topicFolderKey } from '../server/topics.mjs';
import { ServiceError } from '../server/service-error.mjs';
import { digestDefaultPrompt } from './fixtures/prd-9159-prompts.mjs';

const APP = { appId: 'cli_demo', ownerOpenId: 'ou_fixture' };
const DATE = '2026-11-26';
const IDs = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
const reportUrl = id => 'https://example.feishu.cn/docx/' + id;
const digestUrl = reportUrl('Digest');
const slot = (time, date = DATE) => Date.parse(`${date}T${time}:00+08:00`);

function fixture(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const control = { now: slot('12:00'), root: { rootName: '测试根目录', folderToken: 'Root' }, app: APP, notices: [], paths: [], creates: [] };
  const documents = {
    reports: new Map(), archive: [],
    async files(_, parent) { assert.equal(parent, 'DigestFolder'); return this.archive; },
    async read(_, url) {
      if (url !== digestUrl) await control.onSourceRead?.();
      return { content: this.reports.get(url) };
    },
    async create(_, folder, name, content) {
      control.creates.push({ folder, name, content });
      this.archive.push({ name, type: 'docx', url: digestUrl });
      this.reports.set(digestUrl, content);
      if (control.loseCreateReply) throw new Error('timeout after create');
      return digestUrl;
    },
  };
  const service = {
    store, feishuSettings: () => control.root,
    binding: {
      applicationSnapshot: () => control.app,
      requireBound: async () => ({ appId: control.app.appId, openId: control.user ?? control.app.ownerOpenId }),
      async json(args, app) {
        assert.deepEqual(app, APP);
        if (args[0] === 'auth') return { appId: APP.appId, identities: {
          user: { openId: APP.ownerOpenId, available: true, verified: true }, bot: { available: true, verified: true },
        } };
        control.notices.push(args);
        if (control.loseNotificationReply) throw new Error('uncertain delivery');
        return { ok: true };
      },
    },
    directories: {
      async list() { return []; },
      async folder(_, parent, name) {
        control.paths.push([parent, name]);
        return ['主题追踪','Topic Tracking'].includes(name) ? 'TopicsFolder' : 'DigestFolder';
      },
    },
    require: id => store.get(id),
    async createAuthorized(input, key, { scheduled, reportLanguage }) {
      const task = { ...input, reportLanguage, id: key, createdAt: scheduled.scheduledFor, scheduled, notificationRecipient: APP.ownerOpenId,
        notificationApp: APP, feishuRoot: control.root, feishuApp: control.app, status: 'queued', publication: { status: 'pending' } };
      store.save(task);
      store.saveRequest(key, '', task.id);
      return task;
    },
  };
  const worker = () => service.topicDigest = new TopicDigest(service, documents, { now: () => control.now });
  worker();
  const schedules = service.topicSchedules = new TopicSchedules(service);
  const scope = topicScope(control.root, control.app);
  const [early, late] = IDs.map((topicId, i) => ({ topicId, scope, enabled: true, time: i ? '11:00' : '08:00',
    activatedAt: '2026-11-25T01:00:00Z', research: { question: i ? '测试替代路线' : '测试成本 & 供应', sources: ['测试信源'] } }));
  store.saveSetting('topic-schedules', {
    [scope + ':' + early.topicId]: early, [scope + ':' + late.topicId]: late,
    disabled: { ...early, topicId: 'disabled', enabled: false },
    notYetActivated: { ...early, topicId: 'tomorrow', activatedAt: '2026-11-27T01:00:00Z' },
    otherRoot: { ...late, topicId: 'elsewhere', scope: 'other-root' },
  });
  const trigger = (i, date) => schedules.trigger(IDs[i], { scope, scheduledFor: slot(i ? '11:00' : '08:00', date) });
  const record = (task, id, markdown, status = 'ready') => {
    const url = reportUrl(id);
    documents.reports.set(url, markdown);
    store.save({ ...task, status, publication: { status: status === 'ready' ? 'published' : 'failed', url } });
  };
  return { store, scope, service, documents, control, worker, trigger, record };
}

function nativeDigest({ service, store, control }) {
  service.nativeSessions = {};
  service.active = new Map();
  service.directories.list = async () => [];
  service.queuedSaves = { readDraft: async task => task.queuedSave.payload, scheduleDraftCleanup() {} };
  service.save = task => store.save(task);
  service.event = () => {};
  service.createAuthorized = async (input, _key, { topicDigest, reportLanguage }) => {
    const task = { ...input, topicDigest, reportLanguage, id:'native-digest', createdAt:new Date(control.now).toISOString(),
      status:'queued', runs:[], notificationRecipient:APP.ownerOpenId, notificationApp:APP, feishuApp:APP };
    service.topicDigest.claim(task);
    store.save(task);
    return task;
  };
  return service.topicDigest;
}
const nativePrompt = task => queuedSavePrompt(task, { queuedSavePath:'save.mjs', queuedSaveConfig:'save.json' });

test('a missed host callback is recovered while running and unblocks the digest only after the daily report is published', async t => {
  const f = fixture(t);
  const {store, scope, service, control} = f;
  const schedules = service.topicSchedules;
  const plans = schedules.all();
  plans[scope + ':' + IDs[1]].activatedAt = new Date(slot('00:00')).toISOString();
  store.saveSetting('topic-schedules', plans);
  service.nativeSessions = {};
  control.now = slot('10:59');
  t.mock.timers.enable({apis:['Date','setInterval'], now:control.now});
  f.record(await f.trigger(0), 'First', '## 摘要\n第一份。');
  const lateKey = topicScheduleRequestKey(scope, IDs[1], DATE);
  schedules.start();
  try {
    await schedules.catchingUp;
    assert.equal(service.topicDigest.manualStatus(scope).status, 'waiting');
    for (const time of ['11:00', '11:01']) {
      control.now = slot(time);
      t.mock.timers.tick(60_000);
      await schedules.catchingUp;
      assert.equal(store.request(lateKey), undefined);
    }

    control.now = slot('11:02');
    t.mock.timers.tick(60_000);
    await schedules.catchingUp;
    const recovered = store.get(store.request(lateKey).task_id);
    assert.equal(recovered.scheduled.scheduledFor, new Date(slot('11:00')).toISOString());
    assert.equal((await f.trigger(1)).id, recovered.id);
    await service.topicDigest.tick();
    assert.equal(control.creates.length, 0);

    f.record(recovered, 'Second', '## 摘要\n第二份。');
    await service.topicDigest.tick();
    assert.equal(service.topicDigest.manualStatus(scope).status, 'sent');
    assert.equal(control.creates.length, 1);
    assert.equal(store.list().length, 2);
  } finally {
    await schedules.close();
  }
});

test('a pre-task failure is visible, survives restart, and can retry the original date once', async t => {
  const f = fixture(t);
  f.control.now = slot('09:00');
  const {service,store,scope} = f;
  const id = IDs[0], scheduledFor = slot('08:00');
  const key = topicScheduleRequestKey(scope,id,DATE);
  const olderDate = '2026-11-25';
  const plans = service.topicSchedules.all();
  plans[scope+':'+id].activatedAt = new Date(slot('00:00',olderDate)).toISOString();
  store.saveSetting('topic-schedules',plans);
  const olderKey = topicScheduleRequestKey(scope,id,olderDate);
  const create = service.createAuthorized;
  service.createAuthorized = async () => { throw new ServiceError(428,'未找到飞书 CLI'); };
  service.topicDigest.expect(scope,olderDate,id); // Pre-upgrade callback without a task.
  await assert.rejects(f.trigger(0), /未找到飞书 CLI/);
  assert.equal(store.request(key), undefined);
  const schedules = service.topicSchedules = new TopicSchedules(service);
  const server = createApp(service).listen(0,'127.0.0.1');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  await new Promise(resolve => server.once('listening',resolve));
  const url = 'http://127.0.0.1:' + server.address().port;
  const retry = (date=DATE) => fetch(url + '/api/topics/' + id + '/daily-retry',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({scope,date}),
  });
  const failures = schedules.failures();
  assert.deepEqual(failures.map(failure => failure.date),[DATE,olderDate]);
  assert.equal(failures[0].error,'未找到飞书 CLI');
  assert.deepEqual(await fetch(url+'/api/topic-daily-failures').then(res=>res.json()),{count:1});
  assert.equal((await retry()).status,428);

  service.createAuthorized = create;
  const outcomes = await Promise.all([retry(),retry()]);
  assert.deepEqual(outcomes.map(result => result.status).sort(),[200,202]);
  const task = store.get(store.request(key).task_id);
  assert.equal(task.scheduled.scheduledFor,new Date(scheduledFor).toISOString());
  assert.equal(task.topic.window.display,failures[0].window);
  assert.equal(task.topic.window.start,'2026-11-24T16:00:00.000Z');
  const lateCallback = await fetch(url + '/api/topics/trigger/' + id,{
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({scope,scheduledFor:new Date(scheduledFor).toISOString()}),
  });
  assert.equal(lateCallback.status,202);
  assert.equal((await lateCallback.json()).id,task.id);
  assert.equal(schedules.failures('other-root').length,0);
  assert.deepEqual(schedules.failures().map(failure => failure.date),[olderDate]);

  const batch = await fetch(url + '/api/topics/retry-failed-dailies',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({scope}),
  });
  assert.equal(batch.status,200);
  assert.equal((await batch.json()).accepted,0);
  assert.equal(store.request(olderKey),undefined);
  assert.equal((await retry(olderDate)).status,202);
  assert.ok(store.request(olderKey));
  assert.equal(schedules.failures().length,0);
});

test('一键重试补建当天漏启动的日报，沿用计划时段并跳过排队中的日报', async t => {
  const f = fixture(t);
  const {service,store,scope} = f;
  t.mock.timers.enable({apis:['Date'],now:slot('12:00')});
  const [missed,busy] = IDs;
  const plans = service.topicSchedules.all();
  const plan = plans[scope+':'+missed];
  plan.activatedAt = new Date(slot('11:30')).toISOString();
  plan.legacyTrigger = {scope:'previous-binding',topicId:missed};
  store.saveSetting('topic-schedules',plans);
  for (const snapshot of [plan,plans[scope+':'+busy]]) {
    store.save({id:snapshot.topicId,createdAt:'2026-11-25T01:00:00Z',feishuRoot:service.feishuSettings(),
      feishuApp:APP,status:'ready',topic:{...snapshot.research,topicId:snapshot.topicId,workflowVersion:468}});
  }
  const activeDaily = await f.trigger(1);
  service.topicDigest.save(scope,DATE,{retryAt:slot('11:30')});
  const server = createApp(service).listen(0,'127.0.0.1');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve=>server.close(resolve)); });
  await new Promise(resolve=>server.once('listening',resolve));
  const url = 'http://127.0.0.1:' + server.address().port + '/api/topics';
  const read = () => fetch(url).then(result=>result.json());
  const retry = () => fetch(url+'/retry-failed-dailies',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({scope}),
  });
  const available = await read();
  assert.equal(available.missingDailyCount,1);
  assert.equal(available.digestRetryable,true);
  await assert.rejects(service.topicSchedules.trigger(missed,{scope,scheduledFor:slot('08:00')}),/早于日报计划恢复时间/);
  const results = await Promise.all([retry(),retry()]).then(responses=>Promise.all(responses.map(response=>response.json())));
  assert.equal(results[0].accepted + results[1].accepted,1);
  assert.deepEqual(results.map(result=>result.digestRetry).sort(),[null,'waiting']);
  assert.ok(results.every(result=>result.rejected.length===0));
  const newTask = store.get(store.request(topicScheduleRequestKey(scope,missed,DATE)).task_id);
  assert.equal(newTask.scheduled.scheduledFor,new Date(slot('08:00')).toISOString());
  assert.equal(newTask.topic.window.reportDate,'2026-11-25');
  assert.equal(store.get(activeDaily.id).status,'queued');
  assert.equal((await read()).missingDailyCount,0);
  assert.deepEqual(service.topicDigest.roster(scope,DATE,service.topicDigest.days(scope)[DATE]),IDs);
  assert.equal(service.topicDigest.readyTasks(scope,DATE,IDs),null);
  f.record(newTask,'Recovered','内容一');
  f.record(activeDaily,'Scheduled','内容二');
  assert.equal(service.topicDigest.readyTasks(scope,DATE,IDs).length,2);
});

test('PRD 9159 the digest default expands the referenced report and source lines verbatim', () => {
  assert.equal(defaultDigestPrompt, digestDefaultPrompt);
});

for (const launch of ['automatic', 'manual']) test(`PRD 8152 ${launch} default digest uses numbered Heading 1 sections and source links`, async t => {
  const f = fixture(t);
  f.record(await f.trigger(0), 'First', '## 摘要\n- 首份摘要。\n- 进一步说明。');
  f.record(await f.trigger(1), 'Second', '## 摘要\n次份摘要。');
  const digest = nativeDigest(f);
  if (launch === 'automatic') {
    f.store.saveSetting('topic-digest-prompt:' + f.scope, {prompt:'旧版保存的完整自定义 Prompt'});
    assert.deepEqual(digest.settings(f.scope), {prompt:defaultDigestPrompt, requirements:''});
    await digest.tick();
  }
  else await digest.startManual(f.scope);
  const task = f.store.get(digest.manualStatus(f.scope).taskId);
  assert.equal(task.prompt, defaultDigestPrompt);
  assert.equal(task.topicDigest.numberedHeadings, true);
  const executionPrompt = nativePrompt(task);
  assert.ok(executionPrompt.startsWith(defaultDigestPrompt + '\n\n' + REPORT_FORMAT));
  assert.match(executionPrompt, /report 为 3 行纯文本：第一行用 1–2 句话给出总体摘要；以后严格按上方顺序，每份日报用一行写一句话要点/);
  assert.match(executionPrompt, /不得修改飞书文档、创建目录或自行发消息/);
  assert.throws(() => digest.validateSubmission({report:'只交一段总述。'}, task), {status:400});
  // Settings edited while the task is in flight apply only to the next task.
  const requirements = '下次任务强调共同趋势。';
  const settings = await digest.setRequirements(f.scope, requirements);
  assert.deepEqual(settings, {prompt:defaultDigestPrompt + '\n\n【其他要求】\n' + requirements, requirements});
  assert.equal(f.store.get(task.id).prompt, defaultDigestPrompt);
  const payload = digest.validateSubmission({report:'两份日报都有更新。各有不同。\n首份成本 < 10。\n次份没有成本更新。'}, task);
  f.store.save({ ...task, status:'running', queuedSave:{ payload } });
  // Exercise intent reconciliation after the Feishu write succeeds but times out.
  f.control.loseCreateReply = true;
  await digest.tick();
  assert.equal(f.control.notices.length, 0);
  f.control.now += 16_000;
  await f.worker().tick();
  assert.equal(f.control.creates.length, 1);
  assert.equal(f.control.creates[0].content, [
    '<h1>总摘要</h1><p>两份日报都有更新。各有不同。</p>',
    '<h1>主题1: 测试成本 &amp; 供应</h1><p>首份成本 &lt; 10。</p><p>首份摘要。</p><p>进一步说明。</p>',
    `<p><a href="${reportUrl('First')}">主题原文链接</a></p>`,
    '<h1>主题2: 测试替代路线</h1><p>次份没有成本更新。</p><p>次份摘要。</p>',
    `<p><a href="${reportUrl('Second')}">主题原文链接</a></p>`,
  ].join(''));
  assert.equal(f.control.notices.length, 1);
});

for (const numbered of [false, true]) test(`an already-queued draft keeps its ${numbered ? 'numbered' : 'unnumbered'} layout through an uncertain write`, async t => {
  const f = fixture(t);
  f.record(await f.trigger(0), 'First', '## 摘要\n首份摘要。');
  f.record(await f.trigger(1), 'Second', '## 摘要\n次份摘要。');
  const digest = nativeDigest(f);
  const { task } = await digest.startManual(f.scope);
  delete task.topicDigest.layoutVersion;
  if (!numbered) delete task.topicDigest.numberedHeadings;
  const payload = {report:'两份日报已完成。\n首份成本下降。\n次份无变化。'};
  f.store.save({ ...task, status:'running', queuedSave:{ payload } });
  f.control.loseCreateReply = true;
  await digest.tick();
  const [{content}] = f.control.creates;
  if (numbered) {
    assert.match(content, /^<h1>总摘要<\/h1><p>两份日报已完成。<\/p><h1>专题 1：测试成本 &amp; 供应<\/h1>/);
    assert.match(content, /专题原文链接-20261126/);
  } else {
    assert.match(content, /^<h2>总体摘要<\/h2><p>两份日报已完成。<\/p><h2>测试成本 &amp; 供应<\/h2><p>一句话要点：首份成本下降。<\/p><h3>详细摘要<\/h3>/);
    assert.doesNotMatch(content, /<h1>/);
  }
  assert.equal(f.control.notices.length, 0);
  f.control.now += 16_000;
  await f.worker().tick();
  assert.equal(f.control.creates.length, 1);
  assert.equal(f.documents.reports.get(digestUrl), content);
  assert.equal(f.control.notices.length, 1);
});

for (const configured of ['one-off override', 'older queued task']) test(`digest keeps the intro renderer for ${configured}`, async t => {
  const f = fixture(t);
  f.record(await f.trigger(0), 'First', '## 摘要\n首份摘要。');
  f.record(await f.trigger(1), 'Second', '## 摘要\n次份摘要。');
  const digest = nativeDigest(f);
  const { task } = configured === 'one-off override'
    ? await digest.generate(f.scope, defaultDigestPrompt, null)
    : await f.service.topicDigest.startManual(f.scope);
  if (configured === 'older queued task') {
    delete task.topicDigest.readable;
    task.prompt = '这是升级前已排队的旧汇总提示。';
  }
  assert.match(nativePrompt(task), /按上述 Prompt 写汇总导语/);
  assert.doesNotMatch(nativePrompt(task), /report 为 3 行纯文本/);
  const payload = digest.validateSubmission({report:'## 自定义的单行导语 <>&'}, task);
  f.store.save({ ...task, status:'running', queuedSave:{ payload } });
  await f.worker().tick();
  assert.match(f.control.creates[0].content, /^<p>## 自定义的单行导语 &lt;&gt;&amp;<\/p><h2>测试成本 &amp; 供应<\/h2><p>首份摘要。<\/p>/);
  assert.doesNotMatch(f.control.creates[0].content, /总体摘要|一句话要点|详细摘要/);
  assert.equal(f.control.notices.length, 1);
});

test('PRD 6004 waits for later slots and failed reports, then writes all summaries with original links', async t => {
  const f = fixture(t);
  const first = await f.trigger(0);
  f.record(first, 'First', '## 摘要\n- 首份摘要 <b>保留</b>，功耗 < 10 W 而产量 > 100 件。\n## 详情\n不属于摘要');
  await f.service.topicDigest.tick();
  assert.equal(f.service.topicDigest.latest(), null);
  assert.deepEqual(f.control.paths, []); // The second slot has not yet started.
  const second = await f.trigger(1);
  f.record(second, 'Second', '## 摘要\n本日无更新。', 'failed');
  await f.service.topicDigest.tick();
  assert.equal(f.control.creates.length, 0);
  assert.equal(f.control.notices.length, 0);

  assert.equal((await f.trigger(1)).id, second.id); // same schedule slot
  f.record(second, 'Second', '## 摘要\n本日无更新。');
  await Promise.all([f.service.topicDigest.tick(), f.service.topicDigest.tick()]);
  assert.deepEqual(f.control.paths, [['Root', '主题追踪'], ['TopicsFolder', '汇总日报']]);
  assert.equal(f.control.creates.length, 1);
  const [{ folder, name, content }] = f.control.creates;
  assert.equal(folder, 'DigestFolder');
  assert.equal(name, '汇总日报 · ' + DATE);
  assert.match(content, /<h2>测试成本 &amp; 供应<\/h2><p>首份摘要 保留，功耗 &lt; 10 W 而产量 &gt; 100 件。<\/p>/);
  assert.match(content, /<h2>测试替代路线<\/h2><p>本日无更新。<\/p>/);
  assert.doesNotMatch(content, /详情|不属于摘要|<b>/);
  for (const id of ['First', 'Second']) assert.ok(content.includes(`href="${reportUrl(id)}"`));
  assert.deepEqual(f.service.topicDigest.latest(), { date: DATE, url: digestUrl });
  assert.equal(f.control.notices.length, 1);
  assert.match(f.control.notices[0].at(-3), /汇总日报 · 2026-11-26已完成/);
  assert.ok(f.control.notices[0].includes(APP.ownerOpenId));
  assert.equal(f.service.topicDigest.active, null);
  await f.worker().tick();
  assert.equal(f.control.notices.length, 1);
  assert.equal(f.control.creates.length, 1);
});

for (const conflict of [false, true]) test(`PRD 6497 checks the legacy digest archive ${conflict ? 'and rejects cross-root duplicates' : 'without starting a duplicate write'}`, async t => {
  const f = fixture(t);
  f.record(await f.trigger(0), 'First', '## 摘要\n首份摘要。');
  f.record(await f.trigger(1), 'Second', '## 摘要\n次份摘要。');
  const worker = nativeDigest(f);
  const { task } = await worker.startManual(f.scope);
  assert.match(nativePrompt(task), /主题追踪 \/ 汇总日报/);
  f.store.save({ ...task, status:'running', queuedSave:{ payload:{ report:'总摘要\n首份结论\n次份结论' } } });
  // The legacy document appears after preflight, while the model is working.
  const legacyUrl = reportUrl('LegacyDigest');
  const folder = (name, token) => ({ type:'folder', name, token });
  const report = url => ({ type:'docx', name:`汇总日报 · ${DATE}`, url });
  const listings = {
    Root:[folder('专题追踪', 'OldTopics'), folder('主题追踪', 'NewTopics')],
    OldTopics:[folder('汇总日报', 'OldArchive')], NewTopics:[folder('汇总日报', 'NewArchive')],
    OldArchive:[report(legacyUrl)], NewArchive:conflict ? [report(digestUrl)] : [],
  };
  f.service.directories.list = async (_, parent) => listings[parent];
  await worker.tick();
  assert.deepEqual(f.control.paths, []);
  assert.deepEqual(f.control.creates, []);
  assert.deepEqual(f.control.notices, []);
  if (conflict) {
    assert.equal(worker.latest(), null);
    assert.equal(f.store.runtimeLogs({limit:10}).find(item=>item.event==='topic.digest.retry')?.details.code, 'DIGEST_DOCUMENT_CONFLICT');
  } else {
    assert.deepEqual(worker.latest(), { date:DATE, url:legacyUrl });
    assert.equal(f.store.get(task.id).publication.url, legacyUrl);
  }
});

test('digest recovers in a mixed-use archive without modifying unrelated entries', async t => {
  const f = fixture(t);
  f.record(await f.trigger(0), 'First', '## 摘要\n第一份日报。');
  f.record(await f.trigger(1), 'Second', '## 摘要\n第二份日报。');
  const extras = [
    {type:'docx', name:'归档备注', url:reportUrl('Notes')},
    {type:'folder', name:'历史备份', token:'Backup'},
    {type:'shortcut', name:'参考资料', shortcut_info:{target_type:'wiki',target_token:'Reference'}},
    {type:'docx', name:'汇总日报 · 2026-11-25'},
  ];
  f.documents.archive.push(...extras);
  f.store.save({id:'other-scope-topic',createdAt:new Date(f.control.now).toISOString(),status:'ready',
    topic:{topicId:'other-scope-topic',question:'汇总日报'},feishuRoot:{...f.control.root,folderToken:'OtherRoot'},
    feishuApp:f.control.app,publication:{topicFolderToken:'DigestFolder'}});
  await f.service.topicDigest.tick();
  assert.deepEqual(f.documents.archive.slice(0, extras.length), extras);
  assert.deepEqual(f.service.topicDigest.latest(), {date:DATE,url:digestUrl});
  assert.equal(f.control.creates.length, 1);
  assert.equal(f.control.notices.length, 1);
});

for (const { name, code, files, local } of [
  {name:'legacy topic layout',code:'DIGEST_FOLDER_CONFLICT',files:[{type:'folder',name:'日报',token:'LegacyDailies'}]},
  {name:'legacy topic total',code:'DIGEST_FOLDER_CONFLICT',files:[{type:'docx',name:'汇总日报专题调研总报',url:reportUrl('Legacy')}]},
  {name:'empty folder claimed by a local topic',code:'DIGEST_FOLDER_CONFLICT',files:[],local:true},
  {name:'a same-day candidate with no usable link',code:'DIGEST_DOCUMENT_LINK_INVALID',files:[{type:'docx',name:`汇总日报 · ${DATE}`,url:digestUrl}, {type:'docx',name:`汇总日报 · ${DATE}`}]},
  {name:'two distinct existing reports',code:'DIGEST_DOCUMENT_CONFLICT',files:[{type:'docx',name:`汇总日报 · ${DATE}`,url:digestUrl}, {type:'docx',name:`汇总日报 · ${DATE}`,url:reportUrl('Another')}]},
]) test(`digest safely stops for ${name}`, async t => {
  const f = fixture(t);
  f.record(await f.trigger(0), 'First', '## 摘要\n第一份日报。');
  f.record(await f.trigger(1), 'Second', '## 摘要\n第二份日报。');
  f.documents.archive.push(...files);
  if (local) f.store.save({id:'legacy-topic', createdAt:new Date(f.control.now).toISOString(), status:'ready',
    topic:{topicId:'legacy-topic',question:'汇总日报'},feishuRoot:f.control.root,feishuApp:f.control.app,
    publication:{topicFolderToken:'DigestFolder'}});
  await f.service.topicDigest.tick();
  assert.equal(f.control.creates.length, 0);
  assert.equal(f.control.notices.length, 0);
  assert.equal(f.store.runtimeLogs({limit:10}).find(item=>item.event==='topic.digest.retry')?.details.code, code);
});

test('PRD 6023 HTTP manual generation waits for all reports and shares one document and notification with automation', async t => {
  const f = fixture(t);
  const worker = f.service.topicDigest;
  const server = createApp(f.service).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/topics`;
  const generate = (scope = f.scope) => fetch(url + '/digest', {
    method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({scope}),
  });
  const read = async () => (await fetch(url)).json();
  let releaseRead;
  const gate = new Promise(resolve => { releaseRead = resolve; });
  try {
    assert.equal((await generate('old-scope')).status, 409);
    const first = await f.trigger(0);
    f.record(first, 'First', '## 摘要\n第一份已完成。');
    const second = await f.trigger(1);
    f.record(second, 'Second', '## 摘要\n第二份已完成。', 'failed');
    const waiting = await generate();
    assert.equal(waiting.status, 409);
    assert.match((await waiting.json()).error, /尚未全部生成/);
    assert.deepEqual((await read()).digestGeneration, {date:DATE, status:'waiting'});
    assert.equal(f.control.creates.length, 0);
    assert.equal(f.control.notices.length, 0);

    f.record(second, 'Second', '## 摘要\n第二份已完成。');
    f.control.onSourceRead = () => gate;
    for (const response of await Promise.all([generate(), generate()])) {
      assert.equal(response.status, 202);
      assert.deepEqual(await response.json(), { date:DATE, status:'queued' });
    }
    const active = worker.active;
    assert.equal(worker.tick(), active); // no second writer from automation
    assert.deepEqual((await read()).digestGeneration, { date:DATE, status:'queued' });
    releaseRead();
    await active;
    const ready = await read();
    assert.deepEqual(ready.digest, { date:DATE, url:digestUrl });
    assert.deepEqual(ready.digestGeneration, { date:DATE, status:'sent' });
    assert.equal(f.control.creates.length, 1);
    assert.equal(f.control.notices.length, 1);
    assert.ok(f.control.notices[0].includes(APP.ownerOpenId));

    const repeat = await generate();
    assert.equal(repeat.status, 200);
    assert.deepEqual(await repeat.json(), { date:DATE, status:'sent' });
    assert.equal(f.control.creates.length, 1);
    assert.equal(f.control.notices.length, 1);
  } finally {
    releaseRead();
    await worker.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('manual generation retries an unconfirmed notice without creating a new digest', async t => {
  const f = fixture(t);
  f.record(await f.trigger(0), 'First', '## 摘要\n第一份。');
  f.record(await f.trigger(1), 'Second', '## 摘要\n第二份。');
  f.control.loseNotificationReply = true;
  const worker = f.service.topicDigest;
  await worker.generate(f.scope);
  await worker.active;
  assert.deepEqual(worker.manualStatus(f.scope), { date:DATE, status:'notification_failed' });
  assert.deepEqual(worker.latest(), { date:DATE, url:digestUrl });
  f.control.loseNotificationReply = false;
  assert.equal(worker.retryBatch(f.scope),null);
  f.control.now+=31_000;
  await worker.tick();
  assert.equal(worker.days(f.scope)[DATE].notification.review,'unknown');
  assert.equal(f.control.notices.length,1);
  assert.equal(worker.retryBatch(f.scope), 'notification');
  await worker.active;
  assert.deepEqual(worker.manualStatus(f.scope), { date:DATE, status:'sent' });
  assert.equal(f.control.creates.length, 1);
  assert.deepEqual(f.control.notices[0], f.control.notices[1]);
  f.control.now = slot('00:00', '2026-11-27');
  assert.equal(worker.manualStatus(f.scope), null);
});

test('uncertain create and message recover across workers without another document or another notification key', async t => {
  const f = fixture(t);
  const first = await f.trigger(0);
  f.record(first, 'First', '# 标题\n原报告没有独立摘要。');
  f.record(await f.trigger(1), 'Second', '## 摘要\n第二份已完成。');
  f.control.loseCreateReply = true;
  await f.service.topicDigest.tick();
  assert.equal(f.control.creates.length, 1);
  assert.match(f.control.creates[0].content, /正文摘录/);
  assert.equal(f.service.topicDigest.latest(), null);
  assert.equal(f.service.topicDigest.remoteVisible(f.scope, { date: DATE, url: digestUrl }), null);
  assert.equal(f.control.notices.length, 0);
  f.control.loseCreateReply = false;
  // A second listing entry for the same URL is not another document.
  f.documents.archive.push({type:'shortcut',name:`汇总日报 · ${DATE}.DOCX`,url:digestUrl,shortcut_info:{target_type:'docx'}});
  f.control.loseNotificationReply = true;
  let checks = 0;
  f.service.feishuRecovery = {receipts:{
    remember(){},
    async find(binding,app,row,links) {
      checks++;
      assert.deepEqual(links,[digestUrl]);
      assert.equal(row.recipient,APP.ownerOpenId);
      return false;
    },
  }};
  // The stored write intent is authoritative after the remote create, even
  // if a source becomes unavailable before restarting and confirming it.
  f.record(first, 'First', '已不可用', 'failed');
  f.documents.reports.delete(reportUrl('First'));
  f.control.now += 16_000;
  await f.worker().tick();
  assert.equal(f.control.creates.length, 1);
  assert.deepEqual(f.service.topicDigest.latest(), { date: DATE, url: digestUrl });
  assert.equal(f.control.notices.length, 1);
  f.control.loseNotificationReply = false;
  f.control.now += 31_000;
  await f.worker().tick();
  assert.equal(f.control.creates.length, 1);
  assert.deepEqual(f.control.notices[0], f.control.notices[1]);
  assert.equal(checks,1);
  assert.match(f.control.notices[1].at(-1), /^[a-f0-9-]{36}$/);
});

test('late schedule edits are reflected before publication, excluding unfinished stopped plans', async t => {
  const f = fixture(t);
  f.record(await f.trigger(0), 'First', '## 摘要\n第一份。');
  const plans = f.service.topicSchedules.all(), lateKey = f.scope + ':' + IDs[1];
  plans[lateKey].enabled = false;
  f.store.saveSetting('topic-schedules', plans);
  // While the first document is being read, a later slot is enabled again.
  f.control.onSourceRead = () => {
    plans[lateKey].enabled = true;
    f.store.saveSetting('topic-schedules', plans);
    f.control.onSourceRead = null;
  };
  await f.service.topicDigest.tick();
  assert.equal(f.control.creates.length, 0);
  f.record(await f.trigger(1), 'Second', '## 摘要\n第二份。', 'failed');
  plans[lateKey].enabled = false;
  f.store.saveSetting('topic-schedules', plans);
  f.control.now += 16_000;
  await f.service.topicDigest.tick();
  assert.equal(f.control.creates.length, 1);
  const request = f.store.request('topic:' + f.scope + ':' + IDs[1] + ':' + DATE);
  f.record(f.store.get(request.task_id), 'Second', '## 摘要\n第二份。');
  await f.service.topicDigest.tick();
  assert.equal(f.control.creates.length, 1);
  assert.doesNotMatch(f.control.creates[0].content, /第二份/);
});

test('a same-title document with matching abstracts and reserialized source links is reused', async t => {
  const f = fixture(t);
  f.record(await f.trigger(0), 'First', '## 摘要\n第一份关键内容。');
  f.record(await f.trigger(1), 'Second', '## 摘要\n第二份关键内容。');
  f.documents.archive.push({ name:'汇总日报 · ' + DATE, type:'docx', url:digestUrl });
  const content = '<h2>测试成本 &amp; 供应</h2><p><b>第一份关键内容。</b></p><h2>测试替代路线</h2><p>第二份关键内容。</p>' +
    "<a href = 'https&#x3a;//example.feishu.cn/docx/First/?open=1&amp;from=archive#body'>第一份</a>";
  // The same token on a different tenant and a link embedded in an unrelated
  // attribute must not count as a link to the expected source.
  f.documents.reports.set(digestUrl, content + `<a href="https://other.feishu.cn/docx/Second">第二份</a><p title='href="${reportUrl('Second')}"'/>`);
  await f.service.topicDigest.tick();
  assert.equal(f.service.topicDigest.latest(), null);
  assert.equal(f.control.notices.length, 0);
  assert.equal(f.control.creates.length, 0);
  f.documents.reports.set(digestUrl, content + `<a href="${reportUrl('Second')}">第二份</a>`);
  f.control.now += 16_000;
  await f.service.topicDigest.tick();
  assert.deepEqual(f.service.topicDigest.latest(), {date:DATE,url:digestUrl});
  assert.equal(f.control.notices.length, 1);
  assert.equal(f.control.creates.length, 0);
});

test('a same-title document without the report abstracts is not announced', async t => {
  const f = fixture(t);
  f.record(await f.trigger(0), 'First', '## 摘要\n第一份关键内容。');
  f.record(await f.trigger(1), 'Second', '## 摘要\n第二份关键内容。');
  f.documents.archive.push({ name:'汇总日报 · ' + DATE, type:'docx', url:digestUrl });
  f.documents.reports.set(digestUrl, '<a href="'+reportUrl('First')+'">第一份</a><a href="'+reportUrl('Second')+'">第二份</a>');
  await f.service.topicDigest.tick();
  assert.equal(f.service.topicDigest.latest(), null);
  assert.equal(f.control.notices.length, 0);
  assert.equal(f.control.creates.length, 0);
});

test('same-profile account switch during a report read prevents writing', async t => {
  const f = fixture(t);
  f.record(await f.trigger(0), 'First', '## 摘要\n第一份。');
  f.record(await f.trigger(1), 'Second', '## 摘要\n第二份。');
  f.control.onSourceRead = () => { f.control.user = 'ou_replacement'; };
  await f.service.topicDigest.tick();
  assert.equal(f.control.creates.length, 0);
  assert.equal(f.service.topicDigest.latest(), null);
  assert.equal(f.control.notices.length, 0);
});

test('an older incomplete batch does not publish or block the next Beijing send date', async t => {
  const f = fixture(t);
  f.record(await f.trigger(0, '2026-11-25'), 'OldFirst', '## 摘要\n旧日报应独立。');
  f.record(await f.trigger(1, '2026-11-25'), 'OldSecond', '## 摘要\n旧日报失败。', 'failed');
  f.record(await f.trigger(0), 'First', '## 摘要\n新日报一。');
  f.record(await f.trigger(1), 'Second', '## 摘要\n新日报二。');
  await f.service.topicDigest.tick();
  assert.equal(f.control.creates.length, 1);
  assert.equal(f.control.creates[0].name, '汇总日报 · ' + DATE);
  assert.doesNotMatch(f.control.creates[0].content, /旧日报/);
  assert.equal(f.control.notices.length, 1);
});

test('digest does not write or expose prior scope after an account or root switch', async t => {
  const f = fixture(t);
  f.record(await f.trigger(0), 'First', '## 摘要\n第一份已完成。');
  f.record(await f.trigger(1), 'Second', '## 摘要\n第二份已完成。');
  f.control.onSourceRead = () => { f.control.root = { rootName: '另一个目录', folderToken: 'Other' }; };
  await f.service.topicDigest.tick();
  assert.equal(f.control.creates.length, 0);
  assert.equal(f.control.notices.length, 0);
  assert.equal(f.service.topicDigest.latest(), null);
  f.control.root = { rootName: '测试根目录', folderToken: 'Root' };
  f.control.onSourceRead = null;
  f.control.now += 16_000;
  await f.service.topicDigest.tick();
  assert.equal(f.control.creates.length, 1);
  f.control.app = { ...APP, ownerOpenId: 'ou_another' };
  assert.equal(f.service.topicDigest.latest(), null);
});

test('PRD 7466 reads current, legacy and same-scope summary archives without writes or individual reports', async t => {
  const f = fixture(t), worker = f.service.topicDigest;
  const folder = (name, token) => ({type:'folder', name, token});
  const doc = (name, url) => ({type:'docx', name, url});
  const digest = (date, url) => doc(`汇总日报 · ${date}`, url);
  const newest = reportUrl('Newest') + '?from=archive';
  const listings = {
    Root:[folder('专题调研', 'LegacyTopics'), folder('主题追踪', 'CurrentTopics'), folder('专题调研库', 'FlatTopics')],
    CurrentTopics:[folder('汇总日报', 'CurrentArchive'), folder('芯片专题', 'IndividualTopic')],
    LegacyTopics:[folder('汇总日报', 'LegacyArchive'), folder('汇总日报', 'LegacyTopicNamedLikeArchive'),
      {type:'shortcut', name:'汇总日报', shortcut_info:{target_type:'folder',target_token:'CurrentArchive'}}],
    CurrentArchive:[digest(DATE, newest), digest('2026-11-22', reportUrl('CrossRootA')), digest('2026-11-21'),
      digest('2026-11-20', reportUrl('Unconfirmed')), digest('2026-02-30', reportUrl('BadDate')),
      digest('2026-11-18', reportUrl('SameDocument')), digest('2026-11-17', reportUrl('SameDocument') + '/'),
      doc('专题日报 · 2026-11-19', reportUrl('IndividualDaily'))],
    LegacyArchive:[digest(DATE, reportUrl('Newest') + '/#duplicate'), digest('2026-11-24', reportUrl('LegacySummary')),
      digest('2026-11-22', reportUrl('CrossRootB')), digest('2026-11-16', reportUrl('SafeLegacy'))],
    LegacyTopicNamedLikeArchive:[folder('日报', 'LegacyTopicDailies'), digest('2026-11-23', reportUrl('NotAnArchive'))],
  };
  const reads = [];
  f.service.directories.list = async (app, token) => {
    assert.equal(app, APP);
    assert.ok(Object.hasOwn(listings, token), `unexpected read of ${token}`);
    reads.push(token);
    return listings[token];
  };
  worker.save(f.scope, DATE, {url:reportUrl('Newest'), sent:true});
  worker.save(f.scope, '2026-11-25', {url:reportUrl('Stored')}); // published, notification not required
  worker.save(f.scope, '2026-11-21', {url:reportUrl('LocalCannotOverrideConflict')});
  worker.save(f.scope, '2026-11-20', {creating:true, intent:{url:reportUrl('Unconfirmed')}});
  worker.save(f.scope, '2026-11-19', {url:'https://malicious.test/docx/Fake'});
  worker.save(f.scope, '2026-11-15', {url:reportUrl('OtherRecipient'), destination:{notificationRecipient:'ou_other',notificationApp:APP}});
  worker.save(f.scope + ':different-root', '2026-11-28', {url:reportUrl('OtherScope')});
  for (const method of ['saveSetting','save','runtimeLog','deleteSetting']) t.mock.method(f.store, method, () => assert.fail(`${method} must not run`));
  t.mock.method(f.documents, 'read', () => assert.fail('must not fetch document bodies'));

  const server = createApp(f.service).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => {server.closeAllConnections();server.close(resolve);}));
  const base = `http://127.0.0.1:${server.address().port}/api/topics`;
  const history = scope => fetch(base + '/digest/history?' + new URLSearchParams({scope}));
  assert.equal((await fetch(base + '/digest/history')).status, 400);
  assert.equal((await history('stale-scope')).status, 409);
  assert.deepEqual(reads, []);
  const response = await history(f.scope);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), {items:[
    {date:DATE, url:newest},
    {date:'2026-11-25', url:reportUrl('Stored')},
    {date:'2026-11-24', url:reportUrl('LegacySummary')},
    {date:'2026-11-16', url:reportUrl('SafeLegacy')},
  ], hasConflicts:true});
  assert.equal(reads.filter(token => token === 'CurrentArchive').length, 1);
  assert.deepEqual((await (await fetch(base)).json()).digest, {date:DATE, url:reportUrl('Newest')});
  assert.deepEqual([f.control.paths, f.control.creates, f.control.notices], [[], [], []]);
});

test('历史汇总复用完整主题同步，重新核对归属和本地回执，过期后刷新', async t => {
  const {service, control, scope} = fixture(t);
  service.cloudOnly = true;
  const files = {
    Root:[{type:'folder', name:'主题追踪', token:'Topics'}],
    Topics:[{type:'folder', name:'汇总日报', token:'Archive'}],
    Archive:[{type:'docx', name:'汇总日报 · '+DATE, url:digestUrl}],
  };
  const run = async (_, args) => {
    const parent = args[args.indexOf('--folder-token')+1];
    return {stdout:JSON.stringify({ok:true,data:{files:files[parent],has_more:false}})};
  };
  await cloudPublications(service,'topic',{refresh:true,run});
  const worker = service.topicDigest;
  let reads = 0;
  service.directories.list = async () => {reads++;return [];};
  const snapshot = () => worker.history(scope,{snapshot:true});
  assert.deepEqual((await snapshot()).items,[{date:DATE,url:digestUrl}]);
  worker.save(scope, DATE, {url:reportUrl('Conflict')});
  assert.deepEqual(await snapshot(),{items:[],hasConflicts:true});
  control.user = 'ou_other';
  await assert.rejects(snapshot(),{status:428});
  control.user = APP.ownerOpenId;
  control.now += 61000;
  assert.equal((await snapshot()).refresh,true);
  assert.equal(reads,0);
  const fresh = await worker.history(scope);
  assert.deepEqual(fresh.items,[{date:DATE,url:reportUrl('Conflict')}]);
  assert.deepEqual(await snapshot(),fresh);
  assert.equal(reads,1);
});

test('PRD 7466 requires authorization and rejects scope or CLI identity changes while reading', async t => {
  const f = fixture(t), worker = f.service.topicDigest;
  const history = () => worker.history(f.scope);
  let reads = 0;
  f.service.directories.list = async () => { reads++; return []; };
  f.control.user = 'ou_mismatch';
  await assert.rejects(history(), {status:428});
  assert.equal(reads, 0);

  f.control.user = APP.ownerOpenId;
  const root = f.control.root;
  f.service.directories.list = async () => {
    f.control.root = {...root, folderToken:'ChangedRoot'};
    return [];
  };
  await assert.rejects(history(), {status:409, code:'DIGEST_SCOPE_CHANGED'});
  f.control.root = root;
  f.service.directories.list = async () => { throw new Error('sensitive CLI output'); };
  await assert.rejects(history(), error => error.status === 502 && !error.message.includes('sensitive'));

  // Default profiles have no owner in topicScope. Require owner/app proof
  // before showing a stored receipt not present in the user's live listing.
  f.control.app = {mode:'default'};
  f.service.binding.requireBound = async () => ({appId:APP.appId, openId:f.control.user});
  const {scope} = worker.context();
  worker.save(scope, DATE, {url:reportUrl('UnknownOwner')});
  worker.save(scope, '2026-11-25', {url:reportUrl('ConfirmedOwner'), taskId:'digest-job'});
  f.store.save({id:'digest-job', createdAt:new Date(f.control.now).toISOString(), status:'ready',
    topicDigest:{date:'2026-11-25', scope}, notificationRecipient:APP.ownerOpenId, notificationApp:APP});
  f.service.directories.list = async () => [];
  assert.deepEqual(await worker.history(scope), {items:[{date:'2026-11-25',url:reportUrl('ConfirmedOwner')}],hasConflicts:false});
  f.service.directories.list = async () => { f.control.user = 'ou_replacement'; return []; };
  await assert.rejects(worker.history(scope), {status:409});
  assert.deepEqual(await worker.history(scope,{snapshot:true}), {items:[],hasConflicts:false});
});

test('PRD10545 巡检跳过已保存、取消和停用的日报，原账号补齐后自动恢复一次汇总', async t => {
  const {service,store,control,trigger,record} = fixture(t);
  const first = await trigger(0), last = await trigger(1);
  record(first,'Saved','## 摘要\n第一份。');
  const retries = [];
  Object.assign(service, {
    active:new Map(),queue:[],briefingSchedules:{catchUpMissed:async()=>{}},
    assertStorageLocation(){},
    retry(id,stage,{dailyRecovery}) {
      retries.push([id,stage,dailyRecovery.attempts]);
      record({...store.get(id),dailyRecovery},'Recovered','## 摘要\n第二份。');
    }
  });
  const worker = new ScheduledRecovery(service,()=>control.now);
  const failed = {...last,status:'failed',nativeSession:true,cloudOnly:true};
  const inspect = async task => {
    store.save(task);
    worker.track(task);
    control.now += 300000;
    await worker.tick();
  };
  await inspect({...failed, status:'interrupted'});
  await inspect({...failed, publication:{status:'failed',url:reportUrl('AlreadySaved')}});
  const plans=store.setting('topic-schedules'), key=service.topicSchedules.scope()+':'+last.topic.topicId;
  store.saveSetting('topic-schedules',{...plans,[key]:{...plans[key],enabled:false}});
  control.user='ou_someone_else';
  await inspect(failed);
  store.saveSetting('topic-schedules',plans);
  await inspect(failed);
  assert.deepEqual(retries,[]);
  assert.equal(control.creates.length,0);
  control.user=APP.ownerOpenId;
  await inspect(failed);
  await worker.tick();
  assert.deepEqual(retries,[[last.id,'research',1]]);
  assert.equal(control.creates.length,1);
  assert.match(control.creates[0].content,/Recovered/);
});

test('PRD10568 巡检和授权恢复在北京时间跨天后不重试昨日任务，也不发送过期告警', async t => {
  const {service,store,control,trigger} = fixture(t);
  const task = {...await trigger(0), nativeSession:true, cloudOnly:true, status:'failed'};
  const calls = [];
  Object.assign(service, {
    active:new Map(),queue:[],briefingSchedules:{catchUpMissed:async()=>{}},
    assertStorageLocation(){},retry(id) { calls.push(id); },
  });
  control.now = slot('23:54');
  const worker = new ScheduledRecovery(service,()=>control.now);
  const bound = service.binding.requireBound;
  service.binding.requireBound = async () => {
    control.now = slot('00:00','2026-11-27');
    return bound();
  };
  store.save(task);
  worker.track(task);
  control.now += 300000;
  await worker.tick();
  assert.equal(control.now,slot('00:00','2026-11-27'));
  const company = {...task,topic:undefined,briefing:{kind:'daily',window:task.topic.window},
    scheduled:{kind:'daily',scheduledFor:task.scheduled.scheduledFor}};
  service.briefingSchedules.get = () => ({enabled:true});
  for (const [i,report] of [task,{...task,resumeReason:'restart',status:'interrupted'},
    {...company,resumeReason:'authorization'}, {...company,scheduled:undefined},
    {...company,dailyRecovery:{attempts:3,key:'expired'}}].entries()) {
    const expired = {...report,id:'expired-'+i};
    store.save(expired);
    worker.track(expired);
  }
  control.now += 300000;
  await worker.tick();
  assert.deepEqual(calls,[]);
  assert.deepEqual(control.notices,[]);
  assert.equal(worker.pending.size,0);
});

test('旧任务停用后，两个已发布专题仍等三个晚启用专题，全部到齐才汇总一次', async t => {
  const { service, store, scope, control, trigger, record } = fixture(t);
  const schedules = service.topicSchedules, digest = service.topicDigest;
  const plans = schedules.all(), template = plans[scope+':'+IDs[0]];
  const add = (i,question,activatedAt) => {
    const topicId = '33333333-3333-4333-8333-33333333333'+i;
    const plan = {...template,topicId,activatedAt,research:{...template.research,question}};
    plans[scope+':'+topicId] = plan;
    return plan;
  };
  for (const i of [0,1]) record(await trigger(i),'Done'+i,'## 摘要\n原有日报'+i);
  for (let i = 0; i < 4; i++) {
    const plan = add(i,i === 0 ? template.research.question : '已停用'+i,template.activatedAt);
    store.saveSetting('topic-schedules',plans);
    const old = await schedules.trigger(plan.topicId,{scope,scheduledFor:slot('08:00')});
    store.save({...old,status:'failed',dailyRecovery:{attempts:3}});
    plan.enabled = false;
  }
  const late = [4,5,6].map(i => add(i,'晚启用'+i,new Date(slot('11:55')).toISOString()));
  store.saveSetting('topic-schedules',plans);
  await digest.tick();
  assert.equal(control.creates.length,0);
  const day = digest.days(scope)[DATE];
  assert.equal(day.triggered.length,6);
  assert.deepEqual(digest.roster(scope,DATE,day),[...IDs,...late.map(p=>p.topicId)]);
  await Promise.all([schedules.catchUpMissed(control.now),schedules.catchUpMissed(control.now)]);
  assert.equal(store.list().length,9);
  for (const plan of late) {
    const request = store.request(topicScheduleRequestKey(scope,plan.topicId,DATE));
    const task = store.get(request.task_id);
    assert.equal(task.scheduled.scheduledFor,new Date(slot('08:00')).toISOString());
    await digest.tick();
    assert.equal(control.creates.length,0);
    record(task,'New'+plan.topicId.slice(-1),'## 摘要\n'+plan.research.question);
  }
  await digest.tick();
  await schedules.catchUpMissed(control.now);
  await digest.tick();
  assert.equal(control.creates.length,1);
  assert.equal(control.notices.length,1);
  const content = control.creates[0].content;
  for (const token of ['Done0','Done1','New4','New5','New6']) assert.ok(content.includes(reportUrl(token)));
  assert.doesNotMatch(content,/已停用/);
});

test('停用后保留已发布的日报，删除专题连同历史触发标记一起排除，空名单不生成', async t => {
  const { service, scope, store, trigger, record, control } = fixture(t);
  const digest = service.topicDigest, plans = service.topicSchedules.all();
  for (const i of [0,1]) record(await trigger(i),'Ready'+i,'## 摘要\n已生成');
  plans[scope+':'+IDs[0]].enabled = false;
  store.saveSetting('topic-schedules',plans);
  store.saveSetting(topicDeletionKey(control.root,APP,IDs[1]),{status:'deleted'});
  const day = digest.days(scope)[DATE];
  assert.deepEqual(digest.roster(scope,DATE,day),[IDs[0]]);
  store.saveSetting(topicDeletionKey(control.root,APP,IDs[0]),{status:'deleted'});
  assert.deepEqual(digest.roster(scope,DATE,day),[]);
  assert.equal(digest.manualStatus(scope),null);
  await digest.tick();
  assert.equal(control.creates.length,0);
  assert.equal(store.list().length,2);
});

test('同名专题用 ID 与目录区分，新旧 ID 指向同一目录只纳入一次', async t => {
  const { service, scope, store, control } = fixture(t);
  const plans = service.topicSchedules.all();
  const first = plans[scope+':'+IDs[0]], last = plans[scope+':'+IDs[1]];
  last.research = first.research;
  last.activatedAt = new Date(slot('11:50')).toISOString();
  store.saveSetting('topic-schedules',plans);
  const folder = (id,folderToken) => store.saveSetting(topicFolderKey({
    feishuRoot:control.root,feishuApp:APP,topic:{topicId:id},
  }),{folderToken});
  folder(IDs[0],'Old');
  folder(IDs[1],'New');
  const roster = () => service.topicDigest.roster(scope,DATE,{triggered:IDs});
  assert.deepEqual(roster(),IDs);
  folder(IDs[0],'New');
  assert.deepEqual(roster(),[IDs[1]]);
  await service.topicSchedules.catchUpMissed(control.now);
  assert.deepEqual(store.list().map(task=>task.topic.topicId),[IDs[1]]);
});

async function movedTopic(t) {
  const f = fixture(t), { service, store, scope, control, trigger, record } = f;
  record(await trigger(0),'First','## 摘要\n第一份');
  const old = await trigger(1);
  store.save({...old,status:'failed',topicLibrary:{folderToken:'Old'}});
  control.root = {...control.root, locations:{[IDs[1]]:{token:'Next'}}};
  service.cloudOnly = true;
  const files = {Next:[{type:'folder',name:'日报',token:'Daily'}],Daily:[]};
  service.directories.list = async (_,token) => files[token] ?? [];
  const catchUp = () => service.topicSchedules.catchUpMissed(control.now);
  return {...f, old, files, catchUp};
}

test('切换后的飞书目录已有同一统计时段的日报，核对正文后复用并参与汇总，重启不重发', async t => {
  const {service, scope, store, old, files, documents, control, catchUp, worker, trigger} = await movedTopic(t);
  const url = reportUrl('Verified');
  files.Daily.push({type:'docx',name:old.direction,url});
  documents.reports.set(url,'## 摘要\n新目录的日报。');
  await catchUp();
  assert.equal(store.list().length,2);
  assert.equal(store.get(old.id).status,'failed');
  assert.deepEqual(service.topicSchedules.failures(scope,control.now),[]);
  worker();
  assert.equal((await trigger(1)).publication.url,url);
  await service.topicDigest.tick();
  await catchUp();
  await service.topicDigest.tick();
  assert.equal(control.creates.length,1);
  assert.match(control.creates[0].content,/新目录的日报/);
  assert.equal(control.notices.length,1);
});

test('新目录只有往期文档，定时回调与并发补跑共用一次调研', async t => {
  const { store, old, files, catchUp, trigger } = await movedTopic(t);
  files.Daily.push({type:'docx',name:'专题日报 · 往期 · 2026-11-24',url:reportUrl('Older')});
  await Promise.all([catchUp(),trigger(1),catchUp()]);
  await catchUp();
  assert.equal(store.list().length,3);
  const current = await trigger(1);
  assert.notEqual(current.id,old.id);
  assert.equal(current.feishuRoot.locations[IDs[1]].token,'Next');
  assert.equal(store.get(old.id).status,'failed');
});

test('目录中重复、空白、时间段冲突或核验途中换目录时，不创建第二份日报', async t => {
  const {store, old, files, control, trigger, documents} = await movedTopic(t);
  const url = reportUrl('Empty');
  files.Daily.push({type:'docx',name:old.direction,url},{type:'docx',name:old.direction,url:reportUrl('Other')});
  await assert.rejects(trigger(1),/多份/);
  files.Daily.pop();
  await assert.rejects(trigger(1),/正文为空/);
  files.Daily[0].name = old.direction.replace(' 00:00 至',' 01:00 至');
  await assert.rejects(trigger(1),/统计时段/);
  files.Daily[0].name = old.direction;
  documents.reports.set(url,'可读取的日报。');
  control.onSourceRead = () => {control.root = {...control.root,locations:{[IDs[1]]:{token:'Another'}}};};
  await assert.rejects(trigger(1),/已变化/);
  assert.equal(store.list().length,2);
});

test('核对飞书时跨过北京时间午夜，停止补建昨日的日报',async t=>{
  const {service,files,store} = await movedTopic(t);
  t.mock.timers.enable({apis:['Date'],now:slot('23:59')});
  service.directories.list = async (_,token) => {
    t.mock.timers.setTime(slot('00:01','2026-11-27'));
    return files[token] ?? [];
  };
  await service.topicSchedules.catchUpMissed();
  assert.equal(store.list().length,2);
});

test('更换日报子目录后，原任务不会冒充新目录的日报，读取失败也不重复创建', async t => {
  const {service,scope,store,trigger,control,record,documents} = fixture(t);
  record(await trigger(0),'Before','## 摘要\n第一份');
  const old = await trigger(1);
  record({...old,topicLibrary:{folderToken:'Topic',dailyFolderToken:'Previous'}},'PreviousDoc','## 摘要\n旧内容');
  store.saveSetting(topicFolderKey(old),{folderToken:'Topic',dailyFolderToken:'Current'});
  assert.equal(service.topicDigest.readyTasks(scope,DATE,IDs),null);
  service.cloudOnly = true;
  service.directories.list = async () => {throw new Error('incomplete listing');};
  await assert.rejects(trigger(1),/incomplete listing/);
  assert.equal(store.list().length,2);
  const url = reportUrl('NewDoc');
  documents.reports.set(url,'## 摘要\n新内容');
  service.directories.list = async (_,token) => token === 'Topic' ? [{type:'folder',name:'日报',token:'Current'}]
    : token === 'Current' ? [{type:'docx',url,name:'专题日报 · 测试替代路线 · 2026-11-25'}] : [];
  assert.equal((await trigger(1)).publication.url,url);
  await service.topicDigest.tick();
  assert.equal(control.creates.length,1);
  assert.match(control.creates[0].content,/新内容/);
  assert.doesNotMatch(control.creates[0].content,/旧内容/);
});

test('English topic digest reads English and legacy summaries, preserves original links and sends English notices', async t => {
  const f = fixture(t);
  f.record(await f.trigger(0), 'First', '## Executive Summary\n- Market demand grew.\n## Sources\nOmit this.');
  f.record(await f.trigger(1), 'Second', '## 摘要\n历史摘要原文。');
  const digest = nativeDigest(f);
  await digest.setRequirements(f.scope,'Include supply risks.', 'en');
  await digest.tick();
  const task = f.store.get(digest.manualStatus(f.scope).taskId);
  assert.equal(task.reportLanguage,'en');
  assert.match(task.prompt,/Include supply risks/);
  assert.match(nativePrompt(task),/Use English/);
  const payload = digest.validateSubmission({report:'Two reports.\nRisks fell.\nCosts rose.'}, task);
  f.store.save({...task,status:'running',queuedSave:{payload}});
  await digest.tick();
  const {content} = f.control.creates[0];
  assert.match(content, /<h1>Summary<\/h1><p>Two reports\.<\/p><h1>Topic 1/);
  assert.deepEqual(f.control.paths.map(([,name]) => name), ['Topic Tracking','Daily Digests']);
  assert.match(content, /Market demand grew/);
  assert.match(content, /历史摘要原文/);
  assert.doesNotMatch(content, /Omit this/);
  assert.ok(content.includes(reportUrl('First')+'">Source report</a>'));
  assert.match(f.control.notices[0].at(-3), /Daily topic digest .* is ready/);
});

test('automatic topic reports and their digest inherit English from their plans without a connected UI', async t => {
  const f = fixture(t), plans = f.store.setting('topic-schedules');
  for (const id of IDs) plans[f.scope + ':' + id].reportLanguage = 'en';
  f.store.saveSetting('topic-schedules',plans);
  const first = await f.trigger(0);
  assert.equal(first.reportLanguage,'en');
  f.record(first,'First','## Summary\nA.');
  f.record(await f.trigger(1),'Second','## Summary\nB.');
  const digest = nativeDigest(f);
  await digest.tick();
  assert.equal(f.store.get(digest.manualStatus(f.scope).taskId).reportLanguage,'en');
});

test('调度延迟就绪只写一次，修改时间范围后核实旧日报，下一期才按新范围生成',async t=>{
  const {service,scope,store,old,files,documents,trigger,control}=await movedTopic(t);
  const url=reportUrl('Previous');
  files.Daily.push({type:'docx',name:old.direction,url});
  documents.reports.set(url,'原文');
  const plans=service.topicSchedules.all(),plan=plans[scope+':'+IDs[1]];
  plan.sessionId='session';
  store.saveSetting('topic-schedules',plans);
  let writes=0;
  service.nativeSessions={bindSession:async()=>{}};
  service.topicSchedules.host={get:()=>undefined,schedule:{create:async()=>({id:String(++writes)})}};
  setTimeout(()=>{service.briefingSchedules={endpointFile:'endpoint'};},30);
  const info={};
  const result=await service.topicSchedules.save(IDs[1],{time:'11:00',lookbackDays:2,research:plan.research},'zh',info);
  assert.equal(writes,1);
  assert.equal(result.periodChanged,true);
  assert.equal(info.readinessGap,'endpoint');
  assert.equal(info.endpointReady,true);
  await service.topicSchedules.catchUpMissed(control.now);
  const source=await trigger(1);
  assert.equal(source.publication.url,url);
  assert.deepEqual(source.topic.window,old.topic.window);
  assert.equal(store.list().length,2);
  const next=await trigger(1,'2026-11-27');
  assert.equal(Date.parse(next.topic.window.end)-Date.parse(next.topic.window.start),172800000);
});
