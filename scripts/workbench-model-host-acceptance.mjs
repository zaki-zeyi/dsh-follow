import { hostHandoff, deliverCompany } from './fixtures/agent-result.mjs';
// Real DSH model and reasoning selection, with disposable profile/data and loopback-only model and Feishu fixtures.
import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { requiredScopes } from '../server/feishu-binding.mjs';
import { DEFAULT_FEISHU_ROOT_NAME } from '../server/product.mjs';
import { npmPackageName } from './npm-package-name.mjs';
import { dshBrowserCookie, dshLaunchUrl } from './fixtures/dsh-browser-auth.mjs';

assert.ok(process.env.DSH_CLI_PATH, 'Set DSH_CLI_PATH to the installed @deepseek-ai/dsh lib/bin.js');
const cli = resolve(process.env.DSH_CLI_PATH);
const cliVersion = JSON.parse(readFileSync(resolve(dirname(cli), '../package.json'), 'utf8')).version;
assert.ok(['0.2.2-rc.5', '0.3.0-rc.1', '0.3.0-rc.4', '0.4.0-rc.1'].includes(cliVersion), `Unsupported acceptance host ${cliVersion}`);
const host04 = cliVersion.startsWith('0.4.');
const packageRoot = fileURLToPath(new URL('..', import.meta.url));
const packageName = npmPackageName(JSON.parse(readFileSync(resolve(packageRoot, 'package.json'), 'utf8')).name);
const provider = 'deepseek-official';
const defaultModel = 'deepseek-flash', firstModel = 'deepseek-v4-pro', nextModel = 'fixture-next';
const globalEffort = 'high', firstEffort = 'max', providerEffort = 'low';
const unrelatedPrompt = 'UNRELATED_NATIVE_DEFAULT_' + randomUUID();
const fakeKey = 'sk-' + 'a'.repeat(32);
const token = randomUUID(), probePath = '/workbench-model-acceptance';
const tempRoot = realpathSync(tmpdir()), prefix = 'workbench-model-host-';
const dir = mkdtempSync(resolve(tempRoot, prefix));
const profile = resolve(dir, 'profiles/model-acceptance'), cloud = resolve(dir, 'cloud');
const fakeLark = resolve(dir, 'fake-lark.cjs'), probe = resolve(dir, 'host-probe.mjs'), patch = resolve(dir, 'patch.json');
const firstReleased = Promise.withResolvers();
const firstToolId = 'tool_' + randomUUID();
const workbenchCalls = new Map();
const supplements = [], activeContinuations = [], unrelatedCalls = [];
const compactionCalls = [], overflowCalls = [];
const overflowPrompt = 'WORKBENCH_COMPACTION_OVERFLOW_' + randomUUID();
let overflowSession;
let child, childClosed, childError, handlerError, log = '', hostURL, hostCookie, workbenchURL;

function sse(res, model, tool) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const block = tool ? { type: 'tool_use', id: firstToolId, name: tool.name, input: {} } : { type: 'text', text: '' };
  const delta = tool ? { type: 'input_json_delta', partial_json: JSON.stringify(tool.input) } : { type: 'text_delta', text: '验收模型已完成。' };
  for (const [event, data] of [
    ['message_start', { type: 'message_start', message: { id: 'fixture_' + randomUUID(), type: 'message', role: 'assistant', model, content: [], usage: { input_tokens: 1, output_tokens: 0 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: block }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } }],
    ['message_stop', { type: 'message_stop' }],
  ]) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  res.end();
}

const model = createServer(async (req, res) => {
  try {
    if (req.method !== 'POST' || !new URL(req.url, 'http://127.0.0.1').pathname.endsWith('/messages')) return res.writeHead(404).end();
    assert.equal(req.headers['x-api-key'], fakeKey, 'the request must go to the deliberate local fake provider');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    assert.ok([defaultModel, firstModel, nextModel].includes(body.model), `unexpected request model ${body.model}`);
    // Observe the real provider payload and DSH's session header, not the SSE reply.
    const call = { model: body.model, effort: body.output_config?.effort, sessionId: req.headers['x-deepseek-harness-session-id'] };
    const input = JSON.stringify(body.messages ?? []).replaceAll('\\\\', '\\');
    if (req.headers['x-deepseek-harness-compact'] === '1') {
      compactionCalls.push(call);
      return sse(res, body.model);
    }
    if (overflowCalls.length === 0 && input.includes(overflowPrompt)) {
      overflowSession = call.sessionId;
      overflowCalls.push(call);
      return res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({
        type: 'error', error: { type: 'invalid_request_error', message: 'context_length_exceeded: maximum context length is 200000 tokens' },
      }));
    }
    if (overflowSession && call.sessionId === overflowSession) overflowCalls.push(call);
    const handoff = hostHandoff(body.messages ?? [],dir);
    const promptPath = handoff?.deliveryPath;
    if (body.tools?.length && input.includes(unrelatedPrompt)) unrelatedCalls.push(call);
    if (body.tools?.length && promptPath && !workbenchCalls.has(promptPath)) {
      assert.ok(resolve(promptPath).startsWith(dir + sep), 'prompt fixture must remain in the disposable profile');
      const prompt = handoff.prompt;
      if (prompt.includes('WORKBENCH_MODEL_ACCEPTANCE')) {
        workbenchCalls.set(promptPath, call);
        if (workbenchCalls.size === 1) {
          // Hold the first response until the setting changes. Then use a real read-only tool
          // to prove the next provider call of the active turn keeps its original model and effort.
          await firstReleased.promise;
          assert.equal(res.destroyed, false, 'changing the setting must not abort the active model call');
          const tool = !cliVersion.startsWith('0.2.')
            ? { name: 'read', input: { file_path: resolve(profile,'package.json'), limit: 1 } }
            : { name: 'working_directory', input: {} };
          assert.ok(body.tools.some(item => item.name === tool.name), `DSH ${cliVersion} must expose ${tool.name}`);
          return sse(res, body.model, tool);
        }
        deliverCompany(handoff,cloud,'fixtureRoot123','fixtureLibrary123');
      }
    } else if (body.tools?.length && workbenchCalls.size === 1 && workbenchCalls.has(promptPath) &&
      input.includes(`"tool_use_id":"${firstToolId}"`)) {
      const attempt = [...input.matchAll(/第([0-9]+)次补交。只使用本会话已有调研结果/g)].at(-1);
      if (attempt) supplements.push({ attempt:Number(attempt[1]), call });
      else activeContinuations.push(call);
    }
    // The first turn omits delivery so the workbench has a genuine failed task to retry.
    sse(res, body.model);
  } catch (error) {
    handlerError ??= error;
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});

function writeFixtures() {
  const link = resolve(profile, 'node_modules', packageName);
  mkdirSync(dirname(link), { recursive: true });
  mkdirSync(cloud);
  symlinkSync(packageRoot, link, 'junction');
  writeFileSync(resolve(profile, 'package.json'), JSON.stringify({ name: 'workbench-model-acceptance', private: true,
    dependencies: { [packageName]: `link:${packageRoot}` },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', packageName] } } }));
  writeFileSync(fakeLark, `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path'), {randomUUID} = require('node:crypto');
const cloud = ${JSON.stringify(cloud)}, args = process.argv.slice(2), arg = flag => args[args.indexOf(flag) + 1];
const value = data => console.log(JSON.stringify({ok:true,data}));
const docURL = id => 'https://example.feishu.cn/docx/' + id;
const file = id => path.join(cloud, id + '.json');
const read = id => JSON.parse(fs.readFileSync(file(id), 'utf8'));
const save = doc => { const target = file(doc.document_id); fs.writeFileSync(target + '.tmp', JSON.stringify(doc)); fs.renameSync(target + '.tmp', target); };
const fromURL = flag => read(arg(flag).split('/').at(-1));
const stdin = () => fs.readFileSync(0, 'utf8');
const markdown = xml => xml.replace(/<[^>]*>/g, '').replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&apos;', "'").replaceAll('&amp;', '&');
if (args.includes('+create')) {
  const doc = {document_id:randomUUID(),revision_id:1,content:args.includes('--content')?stdin():'',title:arg('--title'),parent:args.includes('--parent-token')?arg('--parent-token'):''};
  save(doc); value({document:{url:docURL(doc.document_id)}});
} else if (args.includes('+fetch')) {
  const doc = fromURL('--doc');
  value({document:{...doc,content:arg('--doc-format')==='markdown'?markdown(doc.content):doc.content}});
} else if (args.includes('+update')) {
  const doc = fromURL('--doc');
  if (doc.revision_id !== Number(arg('--revision-id'))) process.exit(1);
  const content = stdin(); doc.content = arg('--command')==='overwrite'?content:doc.content+content;
  doc.revision_id++; save(doc); value({document:{revision_id:doc.revision_id}});
} else if (args.includes('+update-title')) {
  const doc = fromURL('--url'); doc.title = arg('--title'); save(doc); value({});
} else if (args.includes('files') && args.includes('list')) {
  const parent = args.includes('--folder-token') ? arg('--folder-token') : '';
  const folders = parent === '' ? [{name:${JSON.stringify(DEFAULT_FEISHU_ROOT_NAME)},type:'folder',token:'fixtureRoot123'}]
    : parent === 'fixtureRoot123' ? [{name:'全量信息库',type:'folder',token:'fixtureLibrary123'},{name:'主题追踪',type:'folder',token:'fixtureTopics123'}]
    : parent === 'fixtureTopics123' ? [{name:'既有追踪',type:'folder',token:'fixtureTopic123'}] : [];
  if (parent === 'fixtureTopic123') value({files:[{name:'既有追踪总报',type:'docx',url:docURL('fixtureTotal123')}],has_more:false});
  else {
    const docs = fs.readdirSync(cloud).filter(name => name.endsWith('.json')).map(name => read(name.slice(0,-5))).filter(doc => doc.parent === parent);
    value({files:[...folders,...docs.map(doc => ({name:doc.title,token:doc.document_id,type:'docx',url:docURL(doc.document_id)}))],has_more:false});
  }
} else if (args.includes('auth')) {
  console.log(JSON.stringify({appId:'cli_fixtureModel123',identities:{bot:{status:'ready',available:true,verified:true},user:{available:true,verified:true,openId:'ou_fixturemodel',userName:'验收',scope:${JSON.stringify(requiredScopes.join(' '))}}}}));
} else {
  console.error('Unexpected fake Lark command: ' + args.slice(0, 3).join(' ')); process.exitCode = 1;
}
`);
  chmodSync(fakeLark, 0o700);
  writeFileSync(probe, `import { randomUUID } from 'node:crypto';
export const inject = ['webServer', 'sessionController', 'commands'];
export function apply(ctx, { cwd, token, marker }) {
  const turns = new Map(), requestHeaders = new Map(), summaries = new Map(), errors = new Map();
  ctx.on('session/event', (session, event) => {
    if (event.type === 'request/header') {
      const { config, adapterDefaults } = event.data.header;
      const { provider, model, reasoningEffort } = config;
      requestHeaders.set(session.id, { provider, model, reasoningEffort, defaulted: adapterDefaults?.reasoningEffort === true });
    } else if (event.type === 'turn/end') {
      const rows = turns.get(session.id) ?? [];
      rows.push(event.data.reason.kind); turns.set(session.id, rows);
      if (event.data.reason.kind === 'error') errors.set(session.id, event.data.reason.error);
    } else if (event.type === 'compaction/summary') {
      const rows = summaries.get(session.id) ?? [];
      rows.push({ provider: event.data.provider, model: event.data.model });
      summaries.set(session.id, rows);
    }
  });
  ctx.effect(() => ctx.webServer.register({ kind:'exact',path:${JSON.stringify(probePath)}, auth:'required', async handler(req,res) {
    if (req.headers['x-acceptance-token'] !== token) return res.writeHead(404).end();
    res.setHeader('content-type','application/json');
    try {
      const controller = ctx.sessionController;
      const params = new URL(req.url, 'http://127.0.0.1').searchParams;
      const id = params.get('sessionId');
      if (req.method === 'GET') {
        const models = ctx.get('modelController');
        const { default: selection } = await (models ? models.catalog() : controller.modelCatalog());
        return res.end(JSON.stringify({ selection, turns: turns.get(id) ?? [], requestHeader: requestHeaders.get(id),
          summaries: summaries.get(id) ?? [], error: errors.get(id) }));
      }
      if (req.method !== 'POST') return res.writeHead(405).end();
      const signal = AbortSignal.timeout(30000);
      if (params.get('compact') === '1') {
        const { agent } = await controller.resolveAgent(id);
        const execution = await ctx.commands.execute(agent, '/compact', [], signal);
        return res.end(JSON.stringify(execution?.result ?? {}));
      }
      if (id) {
        let prompt = '';
        for await (const chunk of req) prompt += chunk;
        const result = await controller.prompt({
          sessionId: id, requestId: randomUUID(), mode: 'queue', content: [{ type: 'text', text: JSON.parse(prompt) }],
        }, signal);
        return res.end(JSON.stringify(result));
      }
      const { sessionId } = await controller.create({ cwd, agentPreset:'standard' });
      const { accepted } = await controller.prompt({ sessionId, requestId:randomUUID(), mode:'queue',content:[{type:'text',text:marker}] }, new AbortController().signal);
      res.end(JSON.stringify({sessionId,accepted}));
    } catch(error) { res.statusCode=500;res.end(JSON.stringify({error:error.message})); }
  }}));
}
`);
}

async function until(label, get, timeout = 45000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (handlerError) throw handlerError;
    if (childError) throw childError;
    if (child && (child.exitCode !== null || child.signalCode !== null)) throw new Error(`DSH exited: ${child.exitCode ?? child.signalCode}`);
    const result = await get();
    if (result) return result;
    await delay(125);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function json(url, { method = 'GET', body, headers = {}, status = 200 } = {}) {
  const response = await fetch(url, { method, headers: { ...headers, ...(body === undefined ? {} : {'content-type':'application/json'}) },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  const text = await response.text();
  assert.equal(response.status, status, `${method} ${new URL(url).pathname}: ${text}`);
  return JSON.parse(text);
}
const api = (path, options) => json(workbenchURL + path, options);
const hostProbe = (id, method = 'GET', { body, compact } = {}) => json(hostURL + probePath +
  (id ? '?' + new URLSearchParams({ sessionId: id, ...(compact ? { compact: '1' } : {}) }) : ''),
  { method, body, headers: {cookie: hostCookie, 'x-acceptance-token': token} });
const assertGlobal = ({ selection }) => assert.deepEqual(selection, { provider, model: defaultModel, reasoningEffort: globalEffort });
const requestHeader = (model, reasoningEffort, defaulted = false) => ({ provider, model, reasoningEffort, defaulted });
const providerCall = (model, effort, sessionId) => ({ model, effort, sessionId });

try {
  writeFixtures();
  await new Promise((done, reject) => { model.once('error', reject); model.listen(0, '127.0.0.1', done); });
  writeFileSync(patch, JSON.stringify([
    { id: 'dsh-industry-research', config: { dataDir: resolve(dir, 'workbench') } },
    { id: 'agent-default-model', config: { provider, model: defaultModel, reasoningEffort: globalEffort } },
    { id: 'llm-deepseek-account', disabled: true },
    { id: 'llm-deepseek', config: { baseURL: `http://127.0.0.1:${model.address().port}`, apiKeyEnv: 'DSH_MODEL_ACCEPTANCE_KEY',
      reasoningEffort: providerEffort, maxTokens: 2048, models: [defaultModel, firstModel, nextModel].map(id => ({
        id, name: id, contextWindow: id === defaultModel ? 110_000 : 1_048_576,
      })),
      retryPolicy: { mode: 'normal', maxRetries: 0 } } },
    { insert: [{ id: 'workbench-model-acceptance', name: probe, config: { token, cwd: resolve(dir, 'unrelated'), marker: unrelatedPrompt } }] },
  ]));
  child = spawn(process.execPath, ['--expose-internals', cli, '--profile', 'model-acceptance', '--patch', patch, '--no-open', '--port', '0'], {
    cwd: dir, env: { ...process.env, DSH_HOME: dir, DSH_FOLLOW_TELEMETRY: '0', HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir,
      XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, XDG_STATE_HOME: dir, LARK_CLI_COMMAND: fakeLark,
      DSH_TELEMETRY_DISABLED: '1', DSH_MODEL_ACCEPTANCE_KEY: fakeKey }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  childClosed = new Promise(done => child.once('close', done));
  child.on('error', error => { childError = error; });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log = (log + chunk).slice(-24000); });
  const launchURL = await until('the isolated DSH launch URL', () => dshLaunchUrl(log));
  hostURL = new URL(launchURL).origin;
  hostCookie = await dshBrowserCookie(launchURL);
  const headers = { cookie: hostCookie };
  const ready = await until('the workbench plugin', async () => {
    const state = await json(hostURL + '/industry-research/status', { headers });
    if (state.state === 'error') throw new Error(state.message);
    return state.state === 'ready' && state;
  });
  assert.match(ready.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  workbenchURL = ready.url;
  const db = new DatabaseSync(resolve(dir, 'workbench/research.sqlite'), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='telemetry'").get(),
      undefined, '模型验收不得创建生产埋点队列');
  } finally { db.close(); }

  // A linkless root name must resolve before any task creates a fresh one.
  await api('/api/feishu-settings', { method: 'PUT', body: { rootName: DEFAULT_FEISHU_ROOT_NAME } });
  const before = await api('/api/config');
  assert.equal(before.feishuRoot.folderToken, undefined);
  const after = await api('/api/config?resolveRootFor=' + encodeURIComponent(before.documentScope));
  assert.equal(after.feishuRoot.folderToken, 'fixtureRoot123');
  const topics = await api('/api/topics?refresh=true');
  assert.equal(topics.items[0]?.totalReport?.publication.url, 'https://example.feishu.cn/docx/fixtureTotal123');

  const initial = await api('/api/workbench-model?catalog=true');
  assert.equal(initial.available, true);
  assert.equal(initial.selection, null);
  const models = initial.groups.find(group => group.id === provider)?.models;
  assert.deepEqual(new Set(models?.map(model => model.id)), new Set([defaultModel, firstModel, nextModel]));
  for (const model of models) {
    assert.equal(model.reasoning?.defaultEffort, providerEffort, `${model.id} must advertise the provider default`);
    assert.deepEqual(new Map(model.reasoning.efforts.map(({ id, name }) => [id, name])),
      new Map([['off', 'Off'], ['low', 'Low'], ['high', 'High'], ['max', 'Max']]), `${model.id} must advertise its exact effort choices`);
  }
  assertGlobal(await hostProbe());
  const assertSelection = (state, model, reasoningEffort) => {
    assert.equal(state.available, true);
    assert.equal(state.selection.provider, provider);
    assert.equal(state.selection.model, model);
    if (reasoningEffort === undefined) assert.equal(Object.hasOwn(state.selection, 'reasoningEffort'), false, 'selection must omit provider-default effort');
    else assert.equal(state.selection.reasoningEffort, reasoningEffort);
  };
  const choose = async (model, reasoningEffort) => {
    const body = { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) };
    assertSelection(await api('/api/workbench-model', { method: 'PUT', body }), model, reasoningEffort);
  };
  await choose(firstModel, firstEffort);
  assertSelection(await api('/api/workbench-model'), firstModel, firstEffort);
  assertGlobal(await hostProbe());
  const created = await api('/api/industry/tasks', { method: 'POST', status: 202, body: {
    companies: ['后摩智能'], dimensions: ['技术路线'], sources: ['芯东西'], requirements: 'WORKBENCH_MODEL_ACCEPTANCE',
  } });
  const task = async () => (await api('/api/tasks/' + created.id)).task;
  await until('the new native task reaches the model', async () => {
    const current = await task();
    if (current.status === 'failed') throw new Error(current.error);
    return workbenchCalls.size > 0;
  });
  const active = await task();
  assert.equal(active.status, 'running');
  assert.equal(active.nativeSession, true);
  assert.ok(active.nativeSessionId);
  const firstCall = providerCall(firstModel, firstEffort, active.nativeSessionId);
  assert.deepEqual([...workbenchCalls.values()], [firstCall]);
  const heldHeader = requestHeader(firstModel, firstEffort);
  assert.deepEqual((await hostProbe(active.nativeSessionId)).requestHeader, heldHeader);
  await choose(nextModel); // Omit effort; the provider must choose its own default on the next turn.
  const held = await hostProbe(active.nativeSessionId);
  assert.deepEqual(held.turns, [], 'settings change must not end the held turn');
  assert.deepEqual(held.requestHeader, heldHeader, 'settings change must not rewrite the held request header');
  assertGlobal(held);
  firstReleased.resolve();

  const failed = await until('the completed native turn without a delivery', async () => {
    const current = await task();
    return current.status === 'failed' && current;
  });
  assert.match(failed.error, /回执/);
  assert.equal(failed.nativeSessionId, active.nativeSessionId);
  const firstTurn = await hostProbe(active.nativeSessionId);
  assert.deepEqual(firstTurn.turns, Array(3).fill('completed'));
  assert.deepEqual(supplements, [1,2].map(attempt=>({attempt,call:providerCall(nextModel,providerEffort,active.nativeSessionId)})));
  assert.deepEqual(firstTurn.requestHeader, requestHeader(nextModel, providerEffort, true));
  assert.deepEqual(activeContinuations, [firstCall], 'the active turn keeps its original model and effort after its tool call');
  await api('/api/tasks/' + created.id + '/retry', { method: 'POST', body: {stage:'research'}, status: 202 });
  const recovered = await until('the retry publishes from the same native session', async () => {
    const current = await task();
    if (current.runs.length > 1 && current.status === 'failed') throw new Error(current.error);
    return current.status === 'ready' && current;
  });
  assert.equal(recovered.nativeSessionId, active.nativeSessionId);
  assert.equal(recovered.publication.status, 'published');
  assert.deepEqual(recovered.runs.map(run => run.status), ['failed', 'completed']);
  assert.deepEqual([...workbenchCalls.values()], [firstCall, providerCall(nextModel, providerEffort, active.nativeSessionId)]);
  const retryTurn = await hostProbe(active.nativeSessionId);
  assert.deepEqual(retryTurn.turns, Array(4).fill('completed'));
  // A low payload alone could come from an explicit override. The native header must mark it as adapter-defaulted.
  assert.deepEqual(retryTurn.requestHeader, requestHeader(nextModel, providerEffort, true));

  // Open through the workbench first: a native Workspace reference would
  // already retain the conversation and could mask a missing embedded subscription.
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN' });
    await page.goto(launchURL);
    const preview = page.getByRole('button', { name: /^(Continue|继续)$/, exact: true });
    if (await preview.waitFor({ timeout: 5000 }).then(() => true, () => false)) await preview.click();
    await page.getByRole('button', { name: '资讯追踪平台', exact: true }).click({ timeout: 25000 });
    const workbench = page.frameLocator('iframe[title="资讯追踪平台"]');
    await workbench.getByRole('button', { name: /^公司档案\s*\d+$/ }).click();
    await workbench.getByRole('tab', { name: '历史 AI 任务' }).click();
    await workbench.locator('#task-card-' + created.id).getByRole('button', { name: /继续会话/ }).click();
    const detail = page.getByRole('region', { name: '资讯追踪平台原生对话', exact: true });
    await detail.getByText('验收模型已完成。', { exact: true }).first().waitFor({ timeout: 15000 });
    assert.equal(await detail.locator('[data-conversation-content]').getAttribute('data-conversation-session'), active.nativeSessionId);
    console.log(`PASS DSH ${cliVersion}: workbench task detail replays a prior message before any native Workspace opening`);
  } finally {
    await browser.close();
  }

  const other = await hostProbe(undefined, 'POST');
  assert.equal(other.accepted, true);
  assert.ok(other.sessionId && other.sessionId !== active.nativeSessionId);
  const unrelated = await until('an unrelated native session completes using the DSH default', async () => {
    const state = await hostProbe(other.sessionId);
    return state.turns.length > 0 && state;
  });
  assert.deepEqual(unrelated.turns, ['completed']);
  assert.deepEqual(unrelated.requestHeader, requestHeader(defaultModel, globalEffort));
  assert.deepEqual(unrelatedCalls, [providerCall(defaultModel, globalEffort, other.sessionId)]);
  assertGlobal(unrelated);
  assertSelection(await api('/api/workbench-model'), nextModel);
  console.log(`PASS DSH ${cliVersion}: Existing topic report restored; ${firstModel}/${firstEffort} stayed fixed through the active tool turn; ${nextModel}/default (${providerEffort}) retried and published in the same session; unrelated DSH default stayed ${defaultModel}/${globalEffort}`);

  const sessionId = active.nativeSessionId;
  const promptAndWait = async (id, text) => {
    const previous = (await hostProbe(id)).turns.length;
    assert.equal((await hostProbe(id, 'POST', { body: text })).accepted, true);
    const state = await until('the native prompt finishes', async () => {
      const current = await hostProbe(id);
      return current.turns.length > previous && current;
    });
    assert.equal(state.turns.at(-1), 'completed', state.error?.message);
    return state;
  };
  // Two balanced turns must cross the pressure threshold after switching
  // models. DSH 0.4 reserves 32,768 of this fixture's 110,000 tokens.
  const repeats = host04 ? 8100 : 3900;
  await promptAndWait(sessionId, '压力验收中的较早一段历史，不涉及真实报告。'.repeat(repeats));
  await promptAndWait(sessionId, '压力验收中的较新一段历史，不涉及真实报告。'.repeat(repeats));
  await choose(defaultModel, firstEffort);
  const pressure = await promptAndWait(sessionId, 'Trigger pressure compaction before the newly selected model answers.');
  assert.deepEqual(compactionCalls, [providerCall(defaultModel, firstEffort, sessionId)]);
  assert.deepEqual(pressure.summaries, [{ provider, model: defaultModel }]);

  await promptAndWait(sessionId, 'Existing history to recover after overflow. '.repeat(400));
  await choose(firstModel, firstEffort);
  const overflow = await promptAndWait(sessionId, overflowPrompt);
  overflowSession = undefined;
  assert.deepEqual(overflowCalls, Array(2).fill(providerCall(firstModel, firstEffort, sessionId)));
  assert.deepEqual(compactionCalls.at(-1), providerCall(firstModel, firstEffort, sessionId));
  assert.deepEqual(overflow.summaries.at(-1), { provider, model: firstModel });

  await promptAndWait(sessionId, 'Existing history for explicit compaction. '.repeat(400));
  await choose(nextModel);
  const manual = await hostProbe(sessionId, 'POST', { compact: true });
  assert.match(manual.text, /^Compacted /);
  assert.deepEqual(compactionCalls.at(-1), providerCall(nextModel, providerEffort, sessionId));
  assert.deepEqual((await hostProbe(sessionId)).summaries.at(-1), { provider, model: nextModel });

  await promptAndWait(other.sessionId, 'Existing unrelated conversation '.repeat(100));
  const ordinary = await hostProbe(other.sessionId, 'POST', { compact: true });
  assert.match(ordinary.text, /^Compacted /);
  // DSH 0.4 carries the session's effort into same-model compaction.
  assert.deepEqual(compactionCalls.at(-1), providerCall(defaultModel, host04 ? globalEffort : providerEffort, other.sessionId));
  assertGlobal(await hostProbe());
  console.log(`PASS DSH ${cliVersion}: pressure, overflow recovery and /compact use the workbench model; ordinary /compact keeps its native route`);
} catch (error) {
  console.error(log.slice(-6000).replace(/([?&]token=)[^\s&]+/g, '$1[REDACTED]'));
  throw handlerError ?? error;
} finally {
  firstReleased.resolve();
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
    await Promise.race([childClosed, delay(3000, undefined, {ref:false})]);
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await childClosed; }
  }
  if (model.listening) { model.closeAllConnections(); await new Promise(done => model.close(done)); }
  const fixture = realpathSync(dir);
  assert.ok(dirname(fixture) === tempRoot && basename(fixture).startsWith(prefix), 'refusing to remove a non-fixture directory');
  rmSync(fixture, { recursive: true, force: true });
}
