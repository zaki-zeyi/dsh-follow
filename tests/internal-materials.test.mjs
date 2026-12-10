import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createApp } from '../server/app.mjs';
import { startRuntime } from '../server/runtime.mjs';
import { fixture, until } from './helpers.mjs';
import { mockHost } from './fixtures/fake-native-host.mjs';
import { libraryMergeBlock } from './fixtures/prd-9159-prompts.mjs';
import { agentDeliverySchema } from '../server/agent-delivery.mjs';
import {
  MAX_LOCAL_UPLOAD_BYTES,
  internalMaterialCloudPrompt,
  internalMaterialInputSchema,
  internalMaterialPrompt,
  internalNotificationText,
  prepareInternalMaterial,
} from '../server/internal-materials.mjs';

test('FR04 本地资料大小、URL安全校验与默认逐字稿Prompt', () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'internal-material-input-'));
  const file = resolve(dir, '访谈.mp4');
  writeFileSync(file, 'fixture');
  try {
    const local = prepareInternalMaterial({
      sourceType: 'local',
      source: file,
      requirements: '重点核对融资日期',
    });
    assert.equal(local.internal.sourceLabel, '访谈.mp4');
    assert.equal(local.internal.uploadEligible, true);
    assert.equal(local.internal.fileSize, 7);
    assert.match(local.prompt, /【逐字稿格式】：逐字稿正文严格使用以下格式：\[加粗说话人\] HH:MM:SS/);
    assert.match(local.prompt, /\*\*吴泽艺（Zaki）\*\* 00:18:20/);
    assert.match(local.prompt, /【逐字稿】/);
    assert.match(local.prompt, /重点核对融资日期/);

    const network = prepareInternalMaterial({ sourceType: 'url', source: 'https://example.com/interview?id=1' });
    assert.equal(network.internal.sourceType, 'url');
    assert.equal(network.internal.sourceLabel, 'interview');
    assert.equal(network.internal.uploadEligible, false);
    const feishuDoc = prepareInternalMaterial({ sourceType: 'url', source: 'https://tenant.feishu.cn/docx/LhZUdP9uqoRMEAxJtetc5Ny6neb' });
    assert.equal(feishuDoc.internal.sourceLabel, '网络资料');
    assert.throws(() => prepareInternalMaterial({ sourceType: 'url', source: 'file:///private/secret' }), /http/);
    assert.throws(() => prepareInternalMaterial({ sourceType: 'local', source: resolve(dir, 'missing.m4a') }), /不存在/);
    assert.throws(() => internalMaterialInputSchema.parse({ sourceType: 'local', source: file, extra: true }));

    const large = resolve(dir, 'large.wav');
    const fd = openSync(large, 'w');
    truncateSync(large, MAX_LOCAL_UPLOAD_BYTES + 1);
    closeSync(fd);
    const tooLarge = prepareInternalMaterial({ sourceType: 'local', source: large });
    assert.equal(tooLarge.internal.uploadEligible, false);
    assert.equal(tooLarge.internal.fileSize, MAX_LOCAL_UPLOAD_BYTES + 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR04 可编辑默认 Prompt 保留 PRD 原文并代入配置，手动 Prompt 优先', () => {
  const source = 'https://example.com/interview?id=1';
  const directoryName = '访谈资料';
  const expected = `如果【https://example.com/interview?id=1】是本地文件路径则将原始资料上传到飞书根目录【访谈资料】的【原始资料】下。
帮我解析该【https://example.com/interview?id=1】，如果是视频资料需先根据音轨提取出录音资料再进行解析。如果是录音资料，根据录音生成【逐字稿】，并满足【核对数字】，最终生成【逐字稿】（标注原始资料链接）。保存到飞书根目录【访谈资料】的【逐字稿】。根据【逐字稿】生成会议纪要并标注逐字稿和原始资料链接，上传到飞书根目录【访谈资料】的【会议纪要】。
如果提及全量信息中的【调研公司】，则自动提取去重合并保存到飞书云盘【全量信息】对应的公司资料中。
${libraryMergeBlock}
【逐字稿规则】：已有逐字稿或文档则直接核对使用。校对修复逐字稿的asr错误，保留数字、限定条件、问答原始信息，身份无法确认标为未知，听不清处显示标记。
【逐字稿格式】：逐字稿正文严格使用以下格式：[加粗说话人] HH:MM:SS，下一行写该时段原话；说话人无法确认时写“[加粗说话人 N]”，听不清内容用【听不清】标记。
示例：“
**吴泽艺（Zaki）** 00:18:20
哦，天禧 OS，是吧？
**主讲人** 00:18:34
对，好像主打知识库。 ”`;
  const data = { sourceType: 'url', source, directoryName };
  assert.equal(prepareInternalMaterial({ ...data, requirements: ' 核对数字 ' }).prompt, expected);
  assert.equal(internalMaterialPrompt({ ...data, requirements: ' \n ' }), expected.replace('【核对数字】', '【无】'));
  assert.equal(prepareInternalMaterial(data).prompt, expected.replace('【核对数字】', '【无】'));
  assert.match(internalMaterialPrompt({}), /如果【资料来源】是本地文件路径则将原始资料上传到飞书根目录【其他资料】/);
  const custom = '请按我的顺序整理这份原始访谈。';
  assert.equal(prepareInternalMaterial({ ...data, requirements: '核对数字', prompt: custom }).prompt, custom);
});

test('FR04 飞书交付Prompt复用双目录、限制上传并回传原始资料', () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'internal-material-prompt-'));
  const file = resolve(dir, 'fixture.wav');
  writeFileSync(file, 'fixture');
  try {
    const input = prepareInternalMaterial({ sourceType: 'local', source: file });
    input.internal.fileSize = MAX_LOCAL_UPLOAD_BYTES + 1;
    input.internal.uploadEligible = false;
    const prompt = internalMaterialCloudPrompt({
      ...input,
      id: 'task_internal',
      feishuApp: { mode: 'custom', appId: 'cli_fixture123', profile: 'research-fixture' },
      feishuRoot: { rootName: '行研工作台', folderToken: 'rootFolder' },
      internalFolders: { transcriptFolderToken: 'internalFolder', sourceFolderToken: 'sourceFolder' },
    }, { deliveryPath: 'delivery.json', deliveryRequestId: '12345678-1234-4234-8234-123456789abc' });
    assert.match(prompt, /lark-cli --profile research-fixture/);
    assert.match(prompt, /逐字稿.*internalFolder/);
    assert.match(prompt, /原始资料.*sourceFolder/);
    assert.match(prompt, /超过 100MB，禁止上传/);
    assert.match(prompt, /回执必须补充 sourceTitle/);
    assert.match(prompt, /sourceTitle.*资料真实标题或文件名/);
    assert.match(prompt, /逐字稿正文严格使用/);
    assert.match(prompt, /\*\*吴泽艺（Zaki）\*\* 00:18:20/);
    assert.match(prompt, /sourceMaterialUrl/);
    assert.match(prompt, /逐字稿文档标题严格使用/);
    assert.match(prompt, /会议纪要文档标题严格使用/);
    assert.ok(!prompt.includes('task_internal'));
    assert.ok(!prompt.includes('fixture-secret'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR04 API创建内部资料任务并出现在独立历史列表', async () => {
  const serviceFixture = fixture();
  const server = createApp(serviceFixture.service).listen(0, '127.0.0.1');
  await new Promise(resolveListening => server.once('listening', resolveListening));
  const base = `http://127.0.0.1:${server.address().port}`;
  const file = resolve(serviceFixture.dir, 'meeting.txt');
  writeFileSync(file, '会议记录');
  try {
    const response = await fetch(base + '/api/internal-materials', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'internal-once' },
      body: JSON.stringify({ sourceType: 'local', source: file, requirements: '逐字核对' }),
    });
    assert.equal(response.status, 202);
    const task = await response.json();
    assert.equal(task.internal.sourceLabel, 'meeting.txt');
    assert.match(task.prompt, /逐字核对/);

    const list = await (await fetch(base + '/api/internal-materials')).json();
    assert.ok(list.items.some(item => item.id === task.id && item.internal.sourceLabel === 'meeting.txt'));

    const replay = await fetch(base + '/api/internal-materials', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'internal-once' },
      body: JSON.stringify({ sourceType: 'local', source: file, requirements: '逐字核对' }),
    });
    assert.equal((await replay.json()).id, task.id);

    const invalid = await fetch(base + '/api/internal-materials', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceType: 'url', source: 'ftp://example.com/a.mp3' }),
    });
    assert.equal(invalid.status, 400);
  } finally {
    server.closeAllConnections();
    await new Promise(resolveClose => server.close(resolveClose));
    await serviceFixture.close();
  }
});

test('FR04 通知同时包含解析文档和原始资料，交付回执校验原始链接', () => {
  const text = internalNotificationText({
    internal: { sourceLabel: '访谈.mp4', source: 'D:\\资料\\访谈.mp4' },
    publication: {
      url: 'https://example.feishu.cn/docx/TranscriptDoc',
      sourceMaterialUrl: 'https://example.feishu.cn/file/SourceFile',
    },
  });
  assert.match(text, /TranscriptDoc/);
  assert.match(text, /SourceFile/);
  assert.equal(agentDeliverySchema.safeParse({
    status: 'published',
    folderToken: 'rootFolder',
    reportFolderToken: 'internalFolder',
    sourceFolderToken: 'sourceFolder', materialFolderToken: 'materialFolder', minutesFolderToken: 'minutesFolder', minutesUrl: 'https://example.feishu.cn/docx/MinutesDoc', companies: [],
    sourceMaterialUrl: 'https://example.feishu.cn/file/SourceFile',
    url: 'https://example.feishu.cn/docx/TranscriptDoc',
  }).success, true);
  assert.equal(agentDeliverySchema.parse({
    status: 'published',
    folderToken: 'rootFolder',
    reportFolderToken: 'internalFolder',
    materialFolderToken: 'materialFolder',
    minutesFolderToken: 'minutesFolder',
    minutesUrl: 'https://example.feishu.cn/docx/MinutesDoc',
    companies: [],
    sourceFolderToken: 'sourceFolder',
    sourceTitle: ' 后摩智能项之初：硅基算力会改变我们的生活吗？ ',
    url: 'https://example.feishu.cn/docx/TranscriptDoc',
  }).sourceTitle, '后摩智能项之初：硅基算力会改变我们的生活吗？');
  assert.equal(agentDeliverySchema.safeParse({
    status: 'published',
    folderToken: 'rootFolder',
    reportFolderToken: 'internalFolder',
    materialFolderToken: 'materialFolder',
    minutesFolderToken: 'minutesFolder',
    minutesUrl: 'https://example.feishu.cn/docx/MinutesDoc',
    companies: [],
    sourceFolderToken: 'sourceFolder',
    sourceTitle: 'x'.repeat(241),
    url: 'https://example.feishu.cn/docx/TranscriptDoc',
  }).success, false);
  assert.equal(agentDeliverySchema.safeParse({
    status: 'published',
    folderToken: 'rootFolder',
    reportFolderToken: 'internalFolder',
    sourceMaterialUrl: 'javascript:alert(1)',
    url: 'https://example.feishu.cn/docx/TranscriptDoc',
  }).success, false);
});

test('FR04 原生会话完成逐字稿交付后保存双目录并自动通知绑定用户', async () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'internal-material-native-'));
  const file = resolve(dir, 'interview.txt');
  writeFileSync(file, '访谈原始资料');
  const host = mockHost();
  const messages = [];
  const binding = {
    requireBound: async () => ({ openId: 'ou_internal', appId: 'cli_internal123' }),
    applicationSnapshot: () => ({ mode: 'default' }),
    async json(args) {
      if (args[0] === 'auth') return { appId: 'cli_internal123', identities: { bot: { status: 'ready', available: true, verified: true }, user: { openId: 'ou_internal', available: true } } };
      messages.push(args);
      return { ok: true, data: { message_id: 'om_internal' } };
    },
    close() {},
  };
  host.sessionController.prompt = async request => {
    host.emit(request.sessionId, 'turn/start');
    const promptPath = /请读取 (.+)，按照/.exec(request.content[0].text)?.[1];
    if (promptPath) {
      const prompt = readFileSync(promptPath, 'utf8');
      const deliveryPath = /原子更新 (.+)，本次 requestId/.exec(prompt)?.[1];
      const requestId = /本次 requestId 固定为 ([a-f0-9-]+)/.exec(prompt)?.[1];
      writeFileSync(deliveryPath, JSON.stringify({
        requestId,
        status: 'published',
        folderToken: 'rootFolder',
        reportFolderToken: 'internalFolder',
        sourceFolderToken: 'sourceFolder', materialFolderToken: 'materialFolder', minutesFolderToken: 'minutesFolder', minutesUrl: 'https://example.feishu.cn/docx/MinutesDoc', companies: [],
        sourceMaterialUrl: 'https://example.feishu.cn/file/SourceFile',
        url: 'https://example.feishu.cn/docx/TranscriptDoc',
      }));
    }
    host.emit(request.sessionId, 'turn/end', { kind: 'completed' });
    return { accepted: true };
  };

  const runtime = await startRuntime({ port: 0, dataDir: dir, env: { RESEARCH_MODE: 'native' }, host, binding });
  try {
    const input = prepareInternalMaterial({ sourceType: 'local', source: file, requirements: '核对数字' });
    const task = await runtime.service.createAuthorized(input);
    await until(() => runtime.service.require(task.id).status === 'ready');
    await until(() => runtime.service.require(task.id).notification?.status === 'sent');
    const done = runtime.service.require(task.id);
    assert.equal(done.publication.url, 'https://example.feishu.cn/docx/TranscriptDoc');
    assert.equal(done.publication.sourceMaterialUrl, 'https://example.feishu.cn/file/SourceFile');
    assert.equal(done.internalFolders.transcriptFolderToken, 'internalFolder');
    assert.equal(done.internalFolders.sourceFolderToken, 'sourceFolder');
    assert.equal(done.internalFolders.materialFolderToken, 'materialFolder');
    assert.equal(done.internalFolders.minutesFolderToken, 'minutesFolder');
    assert.equal(done.publication.minutesUrl, 'https://example.feishu.cn/docx/MinutesDoc');
    assert.equal(messages.length, 1);
    assert.ok(messages[0].join(' ').includes('TranscriptDoc'));
    assert.ok(messages[0].join(' ').includes('SourceFile'));
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
