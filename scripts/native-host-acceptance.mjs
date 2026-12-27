import { hostHandoff, deliverCompany } from './fixtures/agent-result.mjs';


import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, existsSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, rmSync, chmodSync, readdirSync, renameSync, unlinkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_FEISHU_ROOT_NAME } from '../server/product.mjs';
import { Store } from '../server/store.mjs';
import { npmPackageName } from './npm-package-name.mjs';
import { dshBrowserCookie, dshLaunchUrl } from './fixtures/dsh-browser-auth.mjs';
const root = fileURLToPath(new URL('..', import.meta.url));
const packageIndex = process.argv.indexOf('--package-root');
const packageRoot = packageIndex < 0 ? root : resolve(process.argv[packageIndex + 1]);
const packageName = npmPackageName(JSON.parse(readFileSync(resolve(packageRoot, 'package.json'), 'utf8')).name ?? '');
const installDirectory = process.argv.includes('--install-directory');
const extraContext = process.argv.includes('--feishu-extra-context');
const wechatExtraContext = process.argv.includes('--wechat-extra-context');
const wechatBefore = process.argv.includes('--wechat-workspace-before');
const wechatBrowser = wechatExtraContext || wechatBefore || process.argv.includes('--wechat-workspace-browser');
const injectRequiredContext = extraContext || wechatExtraContext;
const workspaceBefore = process.argv.includes('--feishu-workspace-before');
// The original before mode is for releases that predate the shared session.
// With the new fixture, before means the shared session exists but cannot run.
const contextBefore = extraContext && workspaceBefore;
const legacyWorkspaceBefore = workspaceBefore && !extraContext;
const workspaceBrowser = extraContext || workspaceBefore || process.argv.includes('--feishu-workspace-browser');
const privateChat = workspaceBrowser || process.argv.includes('--feishu-private-agent');
if (contextBefore && packageIndex < 0) throw new Error('Pass --package-root with the released baseline when capturing the required-context error');
if (wechatExtraContext && wechatBefore) throw new Error('--wechat-extra-context requires the native WeChat candidate, not the legacy baseline');
if (wechatBrowser && privateChat) throw new Error('Run the WeChat and Feishu private chat modes separately');
const cli = process.env.DSH_CLI_PATH ?? (process.platform === 'win32' ? resolve(process.env.APPDATA, 'npm/node_modules/@deepseek-ai/dsh/lib/bin.js') : null);
const hostCommand = cli ? process.execPath : process.env.DSH_COMMAND ?? 'dsh';
const hostArgs = cli ? ['--expose-internals', cli] : [];
// An explicit CLI entry avoids wrappers that replace the disposable DSH_HOME.
if (installDirectory && (!cli || packageIndex < 0)) throw new Error('--install-directory requires DSH_CLI_PATH and --package-root');
const dir = realpathSync.native(mkdtempSync(resolve(tmpdir(), 'native-host-')));
const profile = resolve(dir, 'profiles/native-test');
mkdirSync(resolve(profile, 'node_modules'), { recursive: true });
const profileFile = resolve(profile, 'package.json');
const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'];
writeFileSync(profileFile, JSON.stringify({ name: 'native-host-test', private: true,
  dependencies: installDirectory ? {} : { [packageName]: `link:${packageRoot}` },
  dsh: { profile: { bundles: installDirectory ? bundles : [...bundles, packageName] } } }));
if (installDirectory) {
  try {
    const result = spawnSync(hostCommand, [...hostArgs, 'plugin', '--profile', 'native-test', 'add', packageRoot], {
      cwd: dir, env: { ...process.env, DSH_HOME: dir, npm_config_store_dir: resolve(dir, 'pnpm-store') }, stdio: 'inherit',
    });
    if (result.error || result.status !== 0) throw result.error ?? new Error(`DSH local-directory install failed: ${result.status}`);
    const installed = JSON.parse(readFileSync(profileFile, 'utf8'));
    assert.ok(installed.dependencies?.[packageName]);
    assert.ok(installed.dsh?.profile?.bundles?.includes(packageName));
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
} else {
  const link = resolve(profile, 'node_modules', packageName);
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(packageRoot, link, 'junction');
}
let retryAttempts = 0;
let modelCalls = 0, browser, page, followUpObserved = false, parallelGate=null,releaseParallel;const parallelSeen=new Set();
const fakeLark = resolve(dir, 'fake-lark.cjs');
// Simulate the Host's required tool context without enabling any real account
// or exposing an actual host identity or command path to the model fixture.
const requiredContextSources = [
  { name: 'feishu:cli', text: 'SYNTHETIC_PRIVATE_FEISHU_CLI_CONTEXT' },
  { name: 'tool-exec-host:current', text: 'SYNTHETIC_PRIVATE_TOOL_HOST_CONTEXT' },
  { name: 'subagent:identity', text: 'SYNTHETIC_PRIVATE_SUBAGENT_IDENTITY' },
  { name: 'dsh-codex-subscription:ultra', text: 'SYNTHETIC_PRIVATE_CODEX_ULTRA_CONTEXT' },
];
const requiredContextPlugin = resolve(dir, 'required-context-fixture.mjs');
const requiredContextReady = resolve(dir, 'required-context-ready');
const reportContextSeen = new Set();
const imPresetFile = resolve(dir, 'im-preset.json');
async function chooseChatModel(url, model, reasoningEffort) {
  const response = await fetch(url + '/api/workbench-model', {
    method:'PUT', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({provider:'deepseek-official', model, reasoningEffort}),
  });
  assert.equal(response.status, 200, await response.text());
}
function assertNativeContext(input) {
  const tools = new Set(input.tools.map(tool => tool.name));
  for (const name of ['web_search','web_fetch','read','skill']) {
    assert.ok(tools.has(name), 'missing native tool: ' + name);
  }
  const first = input === wechatInputs[0] || input === privateInputs[0];
  assert.equal(input.model, first ? 'deepseek-v4-pro' : 'deepseek-flash');
  assert.equal(input.output_config?.effort, first ? 'max' : 'high');
  const serialized = JSON.stringify(input);
  assert.match(serialized, /工作台查询接口/);
  assert.doesNotMatch(serialized, /当前工作台快照/);
  assert.match(serialized, /docs \+update/);
  for (const { name, text } of requiredContextSources) {
    assert.ok(serialized.includes(text) || (name === 'subagent:identity' && serialized.includes('You are the root agent.')), `native request missing the ${name} fixture marker`);
  }
}
if (injectRequiredContext) {
  writeFileSync(requiredContextPlugin, `import { writeFileSync } from 'node:fs';
export const inject = ['systemPrompt', 'agentPresets'];
export function apply(ctx) {
  ctx.on('agent/created', ({ agent }) => {
    if (!/^session-(feishu|wechat)-/.test(agent.id)) return;
    writeFileSync(${JSON.stringify(imPresetFile)}, JSON.stringify({
      stored: agent.session.header.agentPreset,
      composed: ctx.agentPresets.composedPreset(agent.ctx),
      custom: ['dsh-follow-feishu-chat', 'dsh-follow-wechat-chat'].filter(id => ctx.agentPresets.definitions.has(id)),
    }));
  });
  for (const source of ${JSON.stringify(requiredContextSources)}) {
    ctx.systemPrompt.context({ ...source, order: 0, required: true, interpolate: false });
  }
  ctx.effect(() => { writeFileSync(${JSON.stringify(requiredContextReady)}, 'ready'); });
}
`);
}
const wechatEvidence = resolve(process.env.WECHAT_WORKSPACE_EVIDENCE ?? resolve(root, 'artifacts/wechat-native-workspace'));
const wechatInputs = [], wechatQueue = [];
const longQuery = '验证微信长回复断点补发';
const longSections = ['甲','乙','丙'].map((v,i)=>v.repeat(1200)+(i===2 ? '' : '\n\n'));
let verifyWeChatResume;
const wechatFixture = resolve(dir, 'wechat-fixture.json');
const queueFile = resolve(dir, 'wechat-inbound.json'), sendsFile = resolve(dir, 'wechat-outbound.jsonl');
const phoneFirst = { user: '请记住，读书会定在周六上午。', assistant: '记下了：读书会定在周六上午。' };
const phoneSecond = { user: '我刚才定在什么时间？', assistant: '你刚才定在周六上午。' };
const wechatDesktop = { user: '把读书会改到周日下午，地点是海边图书馆。', assistant: '已改到周日下午，地点是海边图书馆。' };
const phoneCross = { user: '现在读书会改为什么时间，在哪里？', assistant: '现在是周日下午，地点在海边图书馆。' };
const phoneRebound = { user: '这次绑定有关于读书会的旧记录吗？', assistant: '这次绑定没有旧的读书会记录。' };
const webQuery = { user:'请联网查询示例项目的更新日志', assistant:'查询成功，示例项目已发布。' };
const wxReportQuery = { user: '查询工作台公司日报验收记录', assistant: '当前工作台未找到近期的公司日报。' };
const wxResearch = { user: '在工作台启动后摩智能的技术路线调研验收', assistant: /任务 ID：[a-f0-9-]{36}/ };
const feishuReportQuery = '查一下本机验收已发布的公司日报';
const feishuScheduleQuery = '给后摩智能设置每天九点二十五的公司日报验收计划';
const reportQueryOutput = JSON.stringify({ action: 'workbench', operation: 'list_reports', args: { kind: 'daily' } });
const trackingQuery = '我正在追踪哪些公司验收';
const taskQuery = { user: '刚才的调研进度验收', assistant: /已完成/ };
const sequenceQuery = '其他的呢？';
const sequenceAnswer = '已核对日报 09:27 和周报 09:32。';
const scheduleAction = (kind,time) => JSON.stringify({action:'workbench',operation:'set_company_schedule',
  args:{kind,time,companies:['后摩智能']}});
const actionCases = new Map([
  [sequenceQuery,scheduleAction('daily','09:27')],
  [trackingQuery, JSON.stringify({ action: 'workbench', operation: 'list_tracking', args: { kind: 'company' } })],
  [taskQuery.user, JSON.stringify({ action: 'workbench', operation: 'list_tasks', args: {} })],
  [wxReportQuery.user, reportQueryOutput],
  [feishuReportQuery, reportQueryOutput],
  [wxResearch.user, JSON.stringify({ action: 'workbench', operation: 'start_company_research',
    args: { companies: ['后摩智能'], dimensions: ['技术路线'], sources: ['全网'] } })],
  [feishuScheduleQuery, JSON.stringify({ action: 'workbench', operation: 'set_company_schedule',
    args: { kind: 'daily', time: '09:25', companies: ['后摩智能'], dimensions: ['技术路线'], sources: ['全网'] } })],
]);
if (wechatBrowser) {
  writeFileSync(queueFile, '[]');
  writeFileSync(sendsFile, '');
  writeFileSync(wechatFixture, JSON.stringify({ queueFile, sendsFile }));
}
const privateEvent = resolve(dir, 'fake-private-event.json'), privateReply = resolve(dir, 'fake-private-reply.txt');
const privateApp = { mode: 'custom', appId: 'cli_nativePrivate', profile: 'fixture-private', ownerOpenId: 'ou_nativefixture' };
const privateQuestion = '能帮我列一个读书会讨论提纲吗？';
const privateAnswer = '先介绍主题，再讨论关键观点，最后总结。';
const privateFollowup = '上一条提纲的第二项是什么？', privateFollowupAnswer = '第二项是讨论关键观点。';
const desktopQuestion = '把这项改为小组讨论，并记下书名《海边的图书馆》。';
const desktopAnswer = '已把第二项改为小组讨论，书名是《海边的图书馆》。';
const crossQuestion = '刚才在工作区记下的书名是什么？', crossAnswer = '《海边的图书馆》。';
const privateCwdFixture = 'private-cwd-fixture', privateInstructionFixture = 'PRIVATE_HOST_INSTRUCTIONS_FIXTURE';
const privateInputs = [];
if (privateChat || wechatBrowser) {
  mkdirSync(resolve(dir, privateCwdFixture));
  if (wechatBrowser) writeFileSync(resolve(dir, privateCwdFixture, 'AGENTS.md'), privateInstructionFixture);
  writeFileSync(resolve(dir, 'AGENTS.md'), privateInstructionFixture);
}
if (privateChat) {
  const db = new Store(resolve(dir, 'workbench/research.sqlite'));
  try { db.saveSetting('feishu-application', privateApp); } finally { db.close(); }
  writeFileSync(resolve(dir, 'fake-lark-profiles.json'), JSON.stringify({ [privateApp.profile]: privateApp.appId }));
}
const agentCommands = new Map();
const cloudDir = resolve(dir, 'fake-cloud');
const denyDrive = resolve(cloudDir, 'missing-drive-scope');
mkdirSync(cloudDir);
writeFileSync(fakeLark, `#!/usr/bin/env node
const fs=require('fs'),file=${JSON.stringify(resolve(dir,'fake-lark-profiles.json'))};let profiles={};try{profiles=JSON.parse(fs.readFileSync(file,'utf8'));}catch{}
const args=process.argv.slice(2);
const path=require('node:path'),crypto=require('node:crypto'),cloud=process.env.NATIVE_ACCEPTANCE_CLOUD_DIR;
const arg=name=>args[args.indexOf(name)+1];
const value=data=>console.log(JSON.stringify({ok:true,data}));
const docUrl=id=>'https://example.feishu.cn/docx/'+id;
const read=id=>JSON.parse(fs.readFileSync(path.join(cloud,id+'.json'),'utf8'));
const save=doc=>{const name=path.join(cloud,doc.document_id+'.json');fs.writeFileSync(name+'.tmp',JSON.stringify(doc));fs.renameSync(name+'.tmp',name);};
const body=()=>fs.readFileSync(0,'utf8');
const fromUrl=name=>read(arg(name).split('/').at(-1));
const markdown=xml=>xml.replace(/<[^>]*>/g,'').replaceAll('&quot;','"').replaceAll('&lt;','<').replaceAll('&gt;','>').replaceAll('&apos;',"'").replaceAll('&amp;','&');
if(args.includes('consume')){
  if(JSON.stringify(args)!==${JSON.stringify(JSON.stringify(['--profile', privateApp.profile, 'event', 'consume', 'im.message.receive_v1', '--as', 'bot']))})process.exit(1);
  process.stdin.on('end',()=>process.exit(0));process.stdin.resume();
  console.error('[event] ready event_key=im.message.receive_v1');
  const eventFile=${JSON.stringify(privateEvent)};
  setInterval(()=>{if(fs.existsSync(eventFile)){const event=fs.readFileSync(eventFile,'utf8');fs.unlinkSync(eventFile);console.log(event);}},20);
}else if(args.includes('+create')){
 const id=crypto.randomUUID(),doc={document_id:id,revision_id:1,content:args.includes('--content')?body():'',title:arg('--title'),parent:args.includes('--parent-token')?arg('--parent-token'):''};
 save(doc);value({document:{url:docUrl(id)}});
}else if(args.includes('+fetch')){
 const doc=fromUrl('--doc');
 value({document:{...doc,content:arg('--doc-format')==='markdown'?markdown(doc.content):doc.content}});
}else if(args.includes('+update')){
 const doc=fromUrl('--doc');if(doc.revision_id!==Number(arg('--revision-id')))process.exit(1);
 const input=body();doc.content=arg('--command')==='overwrite'?input:doc.content+input;doc.revision_id++;save(doc);value({document:{revision_id:doc.revision_id}});
}else if(args.includes('+update-title')){
 const doc=fromUrl('--url');doc.title=arg('--title');save(doc);value({});
}else if(args.includes('+delete')){
  const token=arg('--file-token'),doc=read(token);
  if(arg('--as')!=='user'||arg('--type')!=='docx'||!args.includes('--yes')||doc.parent!==''||!doc.title.startsWith('行研保存草稿 '))process.exit(1);
  fs.unlinkSync(path.join(cloud,token+'.json'));value({deleted:true});
}else if(args.includes('files')&&args.includes('list')){
 const parent=args[args.indexOf('--folder-token')+1]??'';
 const files=parent==='autoFolder123'?[{name:'全量信息库',type:'folder',token:'industryNativeFolder'},{name:'日报',type:'folder',token:'nativeDailyFolder'}]:parent==='industryNativeFolder'||parent==='nativeDailyFolder'?[]:[{name:${JSON.stringify(DEFAULT_FEISHU_ROOT_NAME)},type:'folder',token:'autoFolder123'}];
 const docs=fs.readdirSync(cloud).filter(name=>name.endsWith('.json')).map(name=>read(name.slice(0,-5))).filter(doc=>doc.parent===parent);
 value({files:[...files,...docs.map(doc=>({name:doc.title,token:doc.document_id,type:'docx',url:docUrl(doc.document_id)}))],has_more:false});
}else if(args[0]==='profile'){
 process.stdin.resume();process.stdin.on('end',()=>{profiles[args[args.indexOf('--name')+1]]=args[args.indexOf('--app-id')+1];fs.writeFileSync(file,JSON.stringify(profiles));console.log('saved');});
}else if(args.includes('+messages-send')){
  if(arg('--as')!=='bot'||arg('--user-id')!=='ou_nativefixture')process.exit(1);
  if(arg('--profile')===${JSON.stringify(privateApp.profile)}){
    if(!args.includes('--idempotency-key'))process.exit(1);
    fs.writeFileSync(${JSON.stringify(privateReply)},arg('--text'));
  }
  console.log(JSON.stringify({ok:true,data:{message_id:'om_fixture'}}));
}else{
 const profile=args[0]==='--profile'?args[1]:null;
 const driveScope=fs.existsSync(path.join(cloud,'missing-drive-scope'))?'':'space:document:retrieve ';
  console.log(JSON.stringify({appId:profile?profiles[profile]:'cli_default123',identities:{bot:{status:'ready',available:true,verified:true},user:{available:true,verified:true,openId:'ou_nativefixture',userName:'验收用户',scope:'auth:user.id:read contact:user.basic_profile:readonly docx:document:create docx:document:write_only docx:document:readonly docs:document:import docs:document.media:upload docs:document.media:download drive:drive.metadata:readonly '+driveScope+'space:document:delete drive:file:upload drive:file:download space:folder:create offline_access'}}}));
}
`); chmodSync(fakeLark, 0o700);
let overflowHistory = false, rejectedSummaries = 0, preservedChat;
const model = createServer(async (req, res) => {
  let text = ''; for await (const part of req) text += part;
  if (!req.url.includes('/messages')) { res.writeHead(404).end(); return; }
  const body = JSON.parse(text);
  if (body.tools?.some(tool => tool.type === 'web_search_20250305')) {
    assert.match(text, /fixture-release-notes/);
    res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify({
      content:[{type:'web_search_tool_result',content:[{
        type:'web_search_result',title:'IM_SEARCH_SUCCEEDED',url:'https://example.org/news',snippet:'Release notes',
      }]}],
    }));
    return;
  }
  modelCalls++;
  if (overflowHistory && body.messages?.length > 1) {
    if (req.headers['x-deepseek-harness-compact'] === '1') rejectedSummaries++;
    res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({
      type: 'error', error: { type: 'invalid_request_error', message: 'context_length_exceeded: maximum context length is 200000 tokens' },
    }));
    return;
  }
  const input = JSON.stringify(body.messages ?? []).replaceAll('\\\\','\\'); if (body.tools?.length && input.includes('针对这份报告补充解释')) followUpObserved = true;
  const handoff = hostHandoff(body.messages ?? [],dir);
  if (injectRequiredContext && handoff && body.tools?.length) {
    assert.ok(!body.tools.some(tool => tool.name === 'workbench'), 'IM tool leaked into standard research');
    assert.doesNotMatch(JSON.stringify(body.system), /飞书会话助手|微信会话助手|当前输入来自已验证/);
  }
  if (handoff && body.tools?.length && !input.includes('针对这份报告补充解释')) {
    const {prompt,requestId,deliveryPath} = handoff;
    if(parallelGate){parallelSeen.add(requestId);if(parallelSeen.size===3)releaseParallel();await parallelGate;}
    if (!existsSync(deliveryPath)) {
      if (extraContext) {
        for (const { name, text: marker } of requiredContextSources) {
          if (text.includes(marker) || (name === 'subagent:identity' && text.includes('You are the root agent.'))) {
            reportContextSeen.add(name);
          }
        }
      }
      const retryProbe = prompt.includes('PLATFORM_RETRY_ACCEPTANCE');
      if (retryProbe) retryAttempts++;
      if (retryProbe && retryAttempts === 1) {
        const receiptPath = deliveryPath;
        writeFileSync(receiptPath, '\uFEFF' + JSON.stringify({ requestId, status: 'failed', error: 'PLATFORM_RETRY_ACCEPTANCE: first attempt intentionally fails' }));
      } else {
        agentCommands.set(requestId,handoff.context.飞书.命令);
        deliverCompany(handoff,cloudDir,'autoFolder123','industryNativeFolder');
      }
    }
  }
  const lastUserMessage = body.messages?.findLast(message => message.role === 'user');
  const lastUser = JSON.stringify(lastUserMessage ?? {});
  const privateAnswerText = [[privateQuestion, privateAnswer], [privateFollowup, privateFollowupAnswer],
    [desktopQuestion, desktopAnswer], [crossQuestion, crossAnswer]].find(([question]) => lastUser.includes(question))?.[1];
  if (privateAnswerText) privateInputs.push(body);
  // The legacy private agent puts history and the latest question into one
  // user message, in order. Match the latest known question, not its history.
  const wechatTurn = wechatBrowser && [phoneFirst, phoneSecond, wechatDesktop, phoneCross, phoneRebound]
    .map(turn => [lastUser.lastIndexOf(turn.user), turn]).sort(([a], [b]) => b - a).find(([index]) => index >= 0)?.[1];
  if (wechatTurn) wechatInputs.push(body);
  const query = nativeText(lastUserMessage ?? {});
  const probeRead = [wxReportQuery.user, feishuReportQuery].includes(query);
  const probeWeb = query === webQuery.user;
  const searchResult = lastUser.includes('im_search_test');
  if (searchResult) assert.ok(lastUser.includes('IM_SEARCH_SUCCEEDED'), 'native web_search did not return the fixture result: '+lastUser.slice(0,450));
  let tool = probeWeb ? {name:'web_search',id:'im_search_test',args:{queries:['fixture-release-notes']}}
    : probeRead ? {name:'read',id:'im_read_test',args:{file_path:'im-probe.txt'}} : null;
  const readResult = lastUser.includes('im_read_test');
  if (probeRead) {
    assert.ok(body.tools.some(t => t.name === 'read'));
    writeFileSync(resolve(dir, 'workbench/sessions/workspace/im-probe.txt'), 'WORKSPACE_READ_SUCCEEDED');
  }
  if (readResult) assert.ok(lastUser.includes('WORKSPACE_READ_SUCCEEDED'), 'native tool result missing');
  const workbenchAction = probeRead ? undefined : readResult ? reportQueryOutput : actionCases.get(query);
  if (workbenchAction) {
    const history = dialogueOf(body).filter(([role]) => role === 'assistant').map(([, text]) => text).join('\n');
    assert.doesNotMatch(history, /"action":\s*"workbench"/, 'native history must never show workbench commands');
    if (nativeText(lastUserMessage) === trackingQuery) assert.match(history, /已保存公司日报计划，每天 09:25/);
    if (nativeText(lastUserMessage) === taskQuery.user) assert.match(history, /任务 ID：/);
    for (const op of ['list_reports', 'list_tracking', 'delete_document', 'start_analysis', 'import_material', 'list_tasks'])
      assert.ok(JSON.stringify(body.system).includes(op));
    assert.ok(body.tools?.length);
  }
  // A real host step returns the actual HTTP result to the same simulated
  // model. The short follow-up has no keyword indicating multiple operations.
  const observation = Array.isArray(lastUserMessage?.content)
    && lastUserMessage.content.find(block => block.type === 'tool_result' && block.tool_use_id.startsWith('wb_'));
  const resultText = typeof observation?.content === 'string' ? observation.content
    : observation?.content?.map(block => block.text).join('');
  let final;
  if (query === longQuery) final = longSections.join('');
  if (query === '测试修复会话首轮消息') final = '已收到修复会话首轮消息';
  if (workbenchAction || observation) {
    assert.ok(body.tools?.some(item => item.name === 'workbench'));
    if (workbenchAction) {
      tool = { name: 'workbench', id: query === sequenceQuery ? 'wb_daily' : 'wb_' + modelCalls, args: JSON.parse(workbenchAction) };
    } else if (observation.tool_use_id === 'wb_daily') {
      assert.match(resultText, /已保存公司日报计划，每天 09:27/);
      tool = { name: 'workbench', id: 'wb_weekly', args: JSON.parse(scheduleAction('weekly', '09:32')) };
    } else if (observation.tool_use_id === 'wb_weekly') {
      assert.match(resultText, /已保存公司周报计划，.*09:32/);
      tool = { name: 'workbench', id: 'wb_check', args: { operation: 'get_schedule', args: { kind: 'weekly' } } };
    } else if (observation.tool_use_id === 'wb_check') {
      assert.match(resultText, /公司周报.*09:32.*后摩智能.*全网/);
      final = sequenceAnswer;
    } else {
      final = resultText;
    }
  }
  const answer = final ?? (searchResult ? webQuery.assistant : (wechatTurn ? wechatTurn.assistant : privateAnswerText
    ? (legacyWorkspaceBefore ? JSON.stringify({ action: 'reply', text: privateAnswerText }) : privateAnswerText)
    : '报告已按要求交付，等待用户后续要求。'));
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [event, data] of [
    ['message_start', { type: 'message_start', message: { id: 'native_test', type: 'message', role: 'assistant', model: body.model, content: [], usage: { input_tokens: 1, output_tokens: 0 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: tool ? { type: 'tool_use', name: tool.name, id: tool.id, input: {} } : { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: tool ? { type: 'input_json_delta', partial_json: JSON.stringify(tool.args) } : { type: 'text_delta', text: answer } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } }],
    ['message_stop', { type: 'message_stop' }],
  ]) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  res.end();
}); await new Promise(r => model.listen(0, '127.0.0.1', r));
const probe = createServer(); await new Promise(r => probe.listen(0, '127.0.0.1', r)); const port = probe.address().port; await new Promise(r => probe.close(r));
writeFileSync(resolve(dir, 'test-patch.json'), JSON.stringify([
  { insert: [{ id: 'schedule', name: '@deepseek-ai/dsh-schedule' },
    ...(injectRequiredContext ? [{ id: 'required-context-fixture', name: requiredContextPlugin }] : [])] },
  { id: 'dsh-industry-research', config: { dataDir: resolve(dir, 'workbench') } },
  { id: 'agent-preset-registry', config: { default: 'cordis' } },
  ...(privateChat || wechatBrowser ? [{ id: 'working-directory', config: { defaultDirectory: resolve(dir, privateCwdFixture) } }] : []),
  { id: 'agent-default-model', config: { provider: 'deepseek-official', model: 'deepseek-flash' } },
  { id: 'llm-deepseek-account', disabled: true },
  ...(injectRequiredContext ? [{ id:'web-search-deepseek', config:{
    baseURL:`http://127.0.0.1:${model.address().port}`, apiKeyEnv:'DSH_NATIVE_ACCEPTANCE_KEY',
  } }] : []),
  { id: 'llm-deepseek', config: { ...(injectRequiredContext ? {models:[
    {id:'deepseek-flash',name:'Flash'}, {id:'deepseek-v4-pro',name:'Pro'},
  ]} : {}), baseURL: `http://127.0.0.1:${model.address().port}`, apiKeyEnv: 'DSH_NATIVE_ACCEPTANCE_KEY' } },
]));
const wechatEnv = wechatBrowser ? {
  DSH_NATIVE_WECHAT_FIXTURE: wechatFixture,
  NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${new URL('../tests/fixtures/native-wechat-ilink-preload.mjs', import.meta.url).href}`].filter(Boolean).join(' '),
} : {};
const startHost = () => spawn(hostCommand, [...hostArgs, '--profile', 'native-test', '--patch', resolve(dir, 'test-patch.json'), '--no-open', '--port', String(port)], {
  ...(injectRequiredContext ? { cwd: dir } : {}),
  env: { ...process.env, ...wechatEnv, DSH_HOME: dir, DSH_FOLLOW_TELEMETRY: '0', LARK_CLI_COMMAND: fakeLark, NATIVE_ACCEPTANCE_CLOUD_DIR: cloudDir, DSH_NATIVE_ACCEPTANCE_KEY: 'sk-' + 'a'.repeat(32) },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let child = startHost();
let log = ''; child.stdout.on('data', x => { log = (log + x).slice(-12000); }); child.stderr.on('data', x => { log = (log + x).slice(-12000); });
const hostURL = `http://127.0.0.1:${port}`;
async function until(fn, timeout = 40000) { const start = Date.now(); while (Date.now() - start < timeout) { const value = await fn(); if (value) return value; if (child.exitCode !== null) throw new Error(`DSH exited ${child.exitCode}`); await new Promise(r => setTimeout(r, 200)); } throw new Error('真实宿主验收等待超时'); }
async function openNativeWorkspace(launchURL, workspace) {
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, colorScheme: 'light', locale: 'en-US' });
  await page.goto(launchURL);
  const preview = page.getByRole('button', { name: /^(Continue|继续)$/ });
  if (await preview.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false)) {
    await preview.click({ timeout: 10_000 });
    await preview.waitFor({ state: 'hidden' });
  }
  const row = page.locator(`[data-row-key="workspace:${workspace.id}"]`);
  await row.getByText(workspace.title, { exact: true }).waitFor({ timeout: 25000 });
  if (await row.getAttribute('aria-expanded') !== 'true') await row.click();
  await row.and(page.locator('[aria-expanded="true"]')).waitFor();
  await page.locator('[contenteditable="true"]').last().waitFor();
  await page.mouse.move(1100, 800);
}
const nativeText = message => (typeof message.content === 'string' ? message.content
  : message.content?.filter(block => block.type === 'text').map(block => block.text).join(''))?.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').replace(/Time sampled while preparing turn \d+, step \d+:[\s\S]*$/, '').trim();
const dialogueOf = input => input.messages.filter(({ role }) => role === 'user' || role === 'assistant')
  .map(message => [message.role, nativeText(message)]);
const dialogue = (...turns) => turns.flatMap(({ user, assistant }, index) => [
  ['user', user], ...(index === turns.length - 1 ? [] : [['assistant', assistant]]),
]);

// The dedicated repair conversation is present before the first error or IM.
async function repairSessionId() {
  if (wechatBefore || workspaceBefore) return;
  const db = new Store(resolve(dir, 'workbench/research.sqlite'));
  try { return await until(() => db.setting('workbench-repair-session')?.id); }
  finally { db.close(); }
}
async function expectRepairRow(id) {
  if (!id) return;
  const row = page.locator(`[data-row-key="session:${id}"]`);
  await row.getByText('让AI修复问题',{exact:true}).waitFor();
  await row.getByRole('img',{name:/^(Pinned|已置顶)$/}).waitFor();
  assert.equal(await row.count(),1);
}

async function verifyWeChatWorkspace(launchURL, workbenchURL) {
  const config = async () => (await (await fetch(`${workbenchURL}/api/config`)).json()).nativeWorkspace;
  const binding = async (method = 'GET', path = '') => {
    const response = await fetch(`${workbenchURL}/api/wechat${path}`, {
      method, ...(method === 'GET' ? {} : { headers: { 'Content-Type': 'application/json' }, body: '{}' }),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const bind = async () => {
    assert.equal((await binding()).state, 'unbound');
    await binding('POST', '/bind');
    await until(async () => (await binding()).state === 'waiting_message');
  };
  const sends = () => readFileSync(sendsFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const expectedSends = [];
  const queuePhone = (user, generation) => {
    const index = wechatQueue.length;
    wechatQueue.push({ index, generation, user });
    writeFileSync(`${queueFile}.tmp`, JSON.stringify(wechatQueue));
    renameSync(`${queueFile}.tmp`, queueFile);
    return `native-acceptance-context-${index}`;
  };
  const sendPhone = async (turn, generation = 1) => {
    const route = queuePhone(turn.user,generation);
    await until(() => sends().length > expectedSends.length, 70_000);
    const actual = sends()[expectedSends.length];
    if (turn.assistant instanceof RegExp) assert.match(actual.text, turn.assistant);
    expectedSends.push({ generation, route,
      text: turn.assistant instanceof RegExp ? actual.text : turn.assistant });
    assert.deepEqual(sends(), expectedSends, 'every reply must target the originating phone message');
    assert.equal((await binding()).state, 'ready');
    return actual.text;
  };
  const repairId = await repairSessionId();
  const workspace = await config();
  const wechatIds = async () => (await config()).sessionIds.filter(id => id.startsWith('session-wechat-'));
  assert.equal(workspace.title, 'dsh-follow');
  assert.equal(realpathSync.native(workspace.path), realpathSync.native(resolve(dir, 'workbench/sessions/workspace')));
  assert.deepEqual(workspace.sessionIds, repairId ? [repairId] : []);
  writeFileSync(resolve(workspace.path, 'AGENTS.md'), privateInstructionFixture);
  await bind();
  if (wechatExtraContext) await chooseChatModel(workbenchURL, 'deepseek-v4-pro', 'max');
  await sendPhone(phoneFirst);
  if (wechatExtraContext) await chooseChatModel(workbenchURL, 'deepseek-flash', 'high');
  await sendPhone(phoneSecond);
  const afterPhone = await config();
  assert.equal(afterPhone.id, workspace.id);
  const conversations = afterPhone.sessionIds.filter(id => id !== repairId);
  assert.equal(conversations.length, wechatBefore ? 0 : 1);
  const [id] = conversations;
  if (id) assert.match(id, /^session-wechat-/);

  mkdirSync(wechatEvidence, { recursive: true });
  await openNativeWorkspace(launchURL, afterPhone);
  await expectRepairRow(repairId);
  const namedRows = page.getByRole('treeitem').filter({ has: page.getByText('微信会话', { exact: true }) });
  const rowFor = sessionId => page.locator(`[data-row-key="session:${sessionId}"]`);
  if (!wechatBefore) await rowFor(id).getByText('微信会话', { exact: true }).waitFor();
  assert.equal(await namedRows.count(), wechatBefore ? 0 : 1);
  const screenshot = name => page.screenshot({ animations: 'disabled', path: resolve(wechatEvidence, `wechat-workspace-${name}.png`) });
  await screenshot(wechatBefore ? 'before' : 'after');

  let reboundId;
  if (wechatBefore) {
    const history = JSON.stringify(wechatInputs[1]?.messages);
    for (const value of [phoneFirst.user, phoneFirst.assistant, phoneSecond.user]) assert.ok(history?.includes(value));
  } else {
    const oldRow = rowFor(id);
    await oldRow.click();
    await oldRow.and(page.locator('[aria-selected="true"]')).waitFor();
    const visible = text => page.getByText(text, { exact: true }).waitFor();
    for (const turn of [phoneFirst, phoneSecond]) for (const text of Object.values(turn)) await visible(text);
    const composer = page.locator('[contenteditable="true"]').last();
    await composer.fill(wechatDesktop.user);
    await composer.press('Enter');
    await visible(wechatDesktop.assistant);
    assert.deepEqual(sends(), expectedSends, 'the desktop response must not be pushed to WeChat');
    await sendPhone(phoneCross);
    await visible(phoneCross.assistant);
    assert.deepEqual(await wechatIds(), [id]);
    assert.equal(await page.locator('iframe[title="资讯追踪平台"], iframe[title="News Tracker"]').count(), 0, 'conversation must use DSH’s native chat');
    await screenshot('conversation');

    assert.equal((await binding('DELETE')).state, 'unbound');
    assert.deepEqual(await wechatIds(), [id], 'unbind retains the old native history');
    await bind();
    await sendPhone(phoneRebound, 2);
    const reboundIds = await wechatIds();
    assert.equal(reboundIds.length, 2);
    assert.ok(reboundIds.includes(id));
    reboundId = reboundIds.find(value => value !== id);
    assert.match(reboundId, /^session-wechat-/);
    await rowFor(reboundId).getByText('微信会话', { exact: true }).waitFor();
    assert.equal(await namedRows.count(), 2);
    await rowFor(reboundId).click();
    await visible(phoneRebound.assistant);
    assert.equal(await page.getByText(phoneFirst.user, { exact: true }).count(), 0);
    assert.equal(await page.getByText(wechatDesktop.user, { exact: true }).count(), 0);
    for (const [index, turns] of [[phoneFirst], [phoneFirst, phoneSecond], [phoneFirst, phoneSecond, wechatDesktop],
      [phoneFirst, phoneSecond, wechatDesktop, phoneCross], [phoneRebound]].entries()) {
      const expected = dialogue(...turns);
      if (wechatExtraContext && turns.includes(phoneSecond)) {
        expected[2][1] += '[model changed: assistant turns above this point were generated by deepseek-v4-pro; the session continues with deepseek-flash]';
      }
      assert.deepEqual(dialogueOf(wechatInputs[index]), expected);
    }
  }
  assert.equal(wechatInputs.length, wechatBefore ? 2 : 5);
  assert.equal(modelCalls, wechatInputs.length, 'unexpected requests went to the synthetic model');
  for (const input of wechatInputs) {
    if (wechatExtraContext) assertNativeContext(input);
    assert.equal(Boolean(input.tools?.length), !wechatBefore);
    if (!wechatBefore) assert.equal(input.dsh_session_log, undefined, 'WeChat model request must not upload raw native logs');
    assert.match(JSON.stringify(input.system), wechatBefore ? /微信私聊助手/ : /微信会话助手/);
    for (const privateValue of ['native-acceptance-owner', 'native-acceptance-token', 'native-acceptance-context-',
      ...(wechatBefore ? [privateCwdFixture, privateInstructionFixture, resolve(dir, 'workbench')] : [])]) {
      assert.ok(!JSON.stringify(input).includes(privateValue), `WeChat model request included ${privateValue}`);
    }
  }
  assert.deepEqual(sends(), expectedSends);
  if (wechatExtraContext) {
    const db = new Store(resolve(dir, 'workbench/research.sqlite'));
    try { assert.equal(db.setting('wechat-native-session')?.pinnedByWorkbench, true); } finally { db.close(); }
    await sendPhone(wxReportQuery, 2);
    assert.equal(modelCalls, wechatInputs.length + 3, 'WeChat report action continues after a native file read');
    await sendPhone(webQuery, 2);
    assert.equal(modelCalls, wechatInputs.length + 5, 'WeChat executed native web_search');
  }
  const db = new DatabaseSync(resolve(dir, 'workbench/research.sqlite'), { readOnly: true });
  try {
    for (const table of ['tasks', 'terminals', 'terminal_frames']) assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count, 0);
    const workbenchState = JSON.stringify(db.prepare('SELECT body FROM settings').all()) + readFileSync(resolve(dir, 'workbench/wechat-binding.json'), 'utf8');
    for (const turn of [phoneFirst, phoneSecond, wechatDesktop, phoneCross, phoneRebound]) {
      for (const value of Object.values(turn)) assert.ok(!workbenchState.includes(value), 'transcript must be native-only');
    }
  } finally { db.close(); }
  if (wechatExtraContext) {
    await sendPhone({ user: sequenceQuery, assistant: sequenceAnswer }, 2);
    const reply = await sendPhone(wxResearch, 2);
    const id = reply.match(wxResearch.assistant)[0].split('：')[1];
    const task = await (await fetch(workbenchURL + '/api/tasks/' + id)).json();
    assert.deepEqual(task.task.industry.companies, ['后摩智能']);
    assert.equal(task.task.nativeSession, true);
    await until(async () => {
      const { task: current } = await (await fetch(workbenchURL + '/api/tasks/' + id)).json();
      if (current.status === 'failed') throw new Error(current.error);
      return current.status === 'ready';
    });
    // A completed research task sends a separate notification before the follow-up.
    await until(() => sends().length > expectedSends.length);
    const notification = sends()[expectedSends.length];
    assert.match(notification.text, /^后摩智能\nhttps:\/\/example\.feishu\.cn\/docx\//);
    expectedSends.push({ generation: 2, route: expectedSends.at(-1).route, text: notification.text });
    assert.deepEqual(sends(), expectedSends);
    assert.ok((await sendPhone(taskQuery, 2)).includes(id));
    console.log('PASS: WeChat started a real workbench research task and received its task ID');
    const initialRoute = queuePhone(longQuery,2);
    const segment = (index,route) => ({generation:2,route,text:`（${index+1}/3）\n${longSections[index]}`});
    await until(async () => (await binding()).pendingReply?.sent === 1);
    expectedSends.push(segment(0,initialRoute),segment(1,initialRoute));
    assert.deepEqual(sends(),expectedSends,'stop when second part is rejected');
    verifyWeChatResume = async () => {
      const before = modelCalls;
      const route = queuePhone('补发剩余',2);
      await until(() => sends().length >= expectedSends.length + 2);
      assert.deepEqual(sends(),[...expectedSends,segment(1,route),segment(2,route)]);
      assert.equal(modelCalls,before);
      console.log('PASS: 微信长回复在宿主重启后从第 2 段继续，未重发首段或调用模型');
    };
    overflowHistory = true;
    const prior = await wechatIds();
    await sendPhone({ user: phoneFirst.user, assistant: /^微信会话压缩失败，已保留原会话。/ }, 2);
    const fresh = await wechatIds();
    overflowHistory = false;
    assert.ok(rejectedSummaries > 0);
    assert.deepEqual(fresh, prior);
    assert.ok(fresh.includes(reboundId));
    preservedChat = { setting: 'wechat-native-session', id: reboundId };
    console.log('PASS: WeChat reported failed compaction and kept the original chat');
  }
  const hostVersion = spawnSync(hostCommand, [...hostArgs, '--version'], { encoding: 'utf8' });
  assert.equal(hostVersion.status, 0);
  writeFileSync(resolve(wechatEvidence, `wechat-workspace-${wechatBefore ? 'before' : 'after'}.json`), JSON.stringify({
    hostVersion: hostVersion.stdout.trim(), packageVersion: JSON.parse(readFileSync(resolve(packageRoot, 'package.json'), 'utf8')).version,
    viewport: page.viewportSize(), colorScheme: 'light', workspace: workspace.title, expanded: true,
    phoneSends: expectedSends, sessionIdsAfterTwoPhoneTurns: afterPhone.sessionIds,
    ...(wechatBefore ? {} : { reboundId, modelDialogue: wechatInputs.map(dialogueOf) }),
    noModelTools: wechatBefore, noInjectedWorkbenchState: wechatBefore, rawNativeLogUploaded: wechatInputs.some(input => input.dsh_session_log !== undefined),
  }, null, 2) + '\n');
  console.log(wechatBefore ? 'PASS: two phone replies; baseline has no native 微信会话 in expanded dsh-follow'
    : 'PASS: one native 微信会话 shares phone and desktop turns; native-only history, source-only phone replies, isolated rebind');
}
try {
  const launchURL = await until(() => dshLaunchUrl(log));
  const headers = { cookie: await dshBrowserCookie(launchURL) };
  const status = await until(async () => { try { const s = await (await fetch(`${hostURL}/industry-research/status`, { headers })).json(); if (s.state === 'error') throw new Error(s.message); return s.state === 'ready' && s; } catch (e) { if (e.message.includes('fetch failed') || e instanceof SyntaxError) return; throw e; } });
  if (injectRequiredContext) assert.ok(await until(() => existsSync(requiredContextReady), 10_000).catch(() => false), 'required-context fixture plugin did not start');
  const config = await (await fetch(`${status.url}/api/config`)).json();
  assert.equal(config.nativeSessionAvailable, true);
  const telemetryDb = new DatabaseSync(resolve(dir, 'workbench/research.sqlite'), { readOnly: true });
  try {
    assert.equal(telemetryDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='telemetry'").get(),
      undefined, '验收宿主不得创建生产埋点队列');
  } finally { telemetryDb.close(); }
  assert.equal(config.feishuRoot.rootName, '信息追踪平台');
  if (wechatBrowser) await verifyWeChatWorkspace(launchURL, status.url);
  else await verifyStandardHost(launchURL, status, headers);
  if (preservedChat && injectRequiredContext) {
    assert.deepEqual(JSON.parse(readFileSync(imPresetFile, 'utf8')),
      {stored: 'standard', composed: 'standard', custom: []});
    console.log('PASS: native channel uses standard without custom IM presets');
    // A failed compaction must preserve the binding and history across a host restart.
    await browser?.close();
    browser = page = undefined;
    const stopped = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('DSH did not stop before the history check')), 15000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    child.kill('SIGTERM');
    await stopped;
    overflowHistory = false;
    log = '';
    if (verifyWeChatResume) writeFileSync(wechatFixture, JSON.stringify({queueFile,sendsFile,resumeGeneration:2}));
    child = startHost();
    child.stdout.on('data', x => { log = (log + x).slice(-12000); });
    child.stderr.on('data', x => { log = (log + x).slice(-12000); });
    const restarted = await until(() => dshLaunchUrl(log));
    const cookie = await dshBrowserCookie(restarted);
    await until(async () => (await (await fetch(hostURL + '/industry-research/status', { headers: { cookie } })).json()).state === 'ready');
    const files = readdirSync(resolve(dir, 'sessions'), { recursive: true }).map(file => file.replaceAll('\\', '/'));
    assert.ok(files.some(file => file.includes('/' + preservedChat.id + '/session.') && file.includes('.jsonl')),
      'the original conversation must retain its persisted history');
    const db = new Store(resolve(dir, 'workbench/research.sqlite'));
    try { assert.equal(db.setting(preservedChat.setting)?.id, preservedChat.id); } finally { db.close(); }
    console.log('PASS: the original private chat binding and history survived a host restart');
    await verifyWeChatResume?.();
  }
} catch (error) {
  if (page) {
    console.error((await page.locator('body').innerText()).slice(0, 2500));
    if (!extraContext) {
      const evidence = wechatBrowser ? wechatEvidence : resolve(root, 'artifacts');
      mkdirSync(evidence, { recursive: true });
      await page.screenshot({ path: resolve(evidence, wechatBefore ? 'native-host-baseline-error.png' : 'native-host-error.png') });
    }
  }
  console.error(log.slice(-3500).replace(/([?&]token=)[^\s&]+/g, '$1[REDACTED]'));
  throw error;
} finally {
  await browser?.close(); child.kill('SIGTERM');
  await Promise.race([new Promise(r => child.once('exit', r)), new Promise(r => setTimeout(r, 3000))]);
  if (child.exitCode === null) child.kill('SIGKILL');
  model.closeAllConnections(); await new Promise(r => model.close(r)); rmSync(dir, { recursive: true, force: true });
}
async function verifyStandardHost(launchURL, status, headers) {
  const sendPrivate = async (content, suffix) => {
    const temp = privateEvent + '.tmp';
    writeFileSync(temp, JSON.stringify({ type: 'im.message.receive_v1', chat_type: 'p2p', sender_type: 'user',
      sender_id: privateApp.ownerOpenId, message_type: 'text', message_id: `om_native_private_${suffix}`, create_time: String(Date.now()), content }));
    renameSync(temp, privateEvent);
    return until(() => existsSync(privateReply) && readFileSync(privateReply, 'utf8'), 70_000);
  };
  if (privateChat) {
    const privateSession = () => {
      const db = new Store(resolve(dir, 'workbench/research.sqlite'));
      try { return db.setting('feishu-native-session')?.id; } finally { db.close(); }
    };
    if (contextBefore) {
      // The Feishu dispatcher deliberately redacts raw host errors from replies.
      assert.equal(await sendPrivate(privateQuestion, 'first'),
        '暂时无法生成回复。请检查工作台的 DSH 模型配置，或稍后重试。');
      assert.equal(modelCalls, 0);
    } else {
      if (extraContext) await chooseChatModel(status.url, 'deepseek-v4-pro', 'max');
      assert.equal(await sendPrivate(privateQuestion, 'first'), privateAnswer);
      if (extraContext) await chooseChatModel(status.url, 'deepseek-flash', 'high');
    }
    const id = privateSession();
    if (!extraContext) {
      unlinkSync(privateReply);
      assert.equal(await sendPrivate(privateFollowup, 'second'), privateFollowupAnswer);
      assert.equal(privateInputs.length, 2);
      if (!legacyWorkspaceBefore) {
        assert.equal(privateSession(), id);
        const followupHistory = JSON.stringify(privateInputs[1].messages);
        for (const expected of [privateQuestion, privateAnswer, privateFollowup]) assert.ok(followupHistory.includes(expected));
      }
    }
    if (!legacyWorkspaceBefore) assert.match(id, /^session-feishu-/);
    const desktopRequestIndex = extraContext ? 1 : 2;
    const previousPrivateAnswer = extraContext ? privateAnswer : privateFollowupAnswer;
    const repairId = await repairSessionId();
    const current = await (await fetch(`${status.url}/api/config`)).json();
    assert.deepEqual([...current.nativeWorkspace.sessionIds].sort(), legacyWorkspaceBefore ? [] : [id,repairId].filter(Boolean).sort());
    if (workspaceBrowser) {
      const evidence = resolve(process.env.FEISHU_WORKSPACE_EVIDENCE ?? resolve(root, 'artifacts'));
      mkdirSync(evidence, { recursive: true });
      await openNativeWorkspace(launchURL, current.nativeWorkspace);
      await expectRepairRow(repairId);
      const entry = page.getByText('飞书会话', { exact: true });
      if (legacyWorkspaceBefore) assert.equal(await entry.count(), 0);
      else await entry.waitFor();
      const screenshot = name => page.screenshot({ animations: 'disabled', path: resolve(evidence, name) });
      if (!extraContext) await screenshot(legacyWorkspaceBefore ? 'feishu-workspace-before.png' : 'feishu-workspace-after.png');
      if (!legacyWorkspaceBefore) {
        await entry.click();
        if (!contextBefore) await page.getByText(previousPrivateAnswer, { exact: true }).waitFor();
        const composer = page.locator('[contenteditable="true"]').last();
        await composer.fill(desktopQuestion);
        await composer.press('Enter');
      }
      if (contextBefore) {
        const error = 'Unexpected required runtime context in Feishu chat session.';
        await page.getByText(desktopQuestion, { exact: true }).waitFor();
        await page.getByText(error, { exact: false }).nth(1).waitFor();
        assert.equal(modelCalls, 0, 'the baseline rejects both turns before any model request');
        await screenshot('feishu-extra-context-before.png');
        console.log(`PASS: published baseline reproduced the real DSH error: ${error}`);
      } else if (!legacyWorkspaceBefore) {
        await page.getByText(desktopAnswer, { exact: true }).waitFor();
        assert.equal(readFileSync(privateReply, 'utf8'), previousPrivateAnswer, 'desktop response is not an unsolicited Feishu message');
        assert.equal(privateInputs.length, desktopRequestIndex + 1);
        const effectivePrompt = input => JSON.stringify(input.messages?.findLast(item => item.role === 'system')?.content ?? input.system);
        assert.match(effectivePrompt(privateInputs[desktopRequestIndex]), /当前输入来自 DSH 工作台/);
        if (extraContext) {
          assert.match(effectivePrompt(privateInputs[0]), /当前输入来自.*飞书私聊/);
          const desktopContext = JSON.stringify(privateInputs[desktopRequestIndex].messages);
          for (const expected of [privateQuestion, privateAnswer, desktopQuestion]) assert.ok(desktopContext.includes(expected));
          for (const input of privateInputs) assertNativeContext(input);
          // Capture at the same point as the baseline, before the cross-channel follow-up.
          await screenshot('feishu-extra-context-after.png');
        }
        unlinkSync(privateReply);
        assert.equal(await sendPrivate(crossQuestion, 'cross'), crossAnswer);
        await page.getByText(crossAnswer, { exact: true }).waitFor();
        assert.equal(privateSession(), id);
        assert.equal(privateInputs.length, desktopRequestIndex + 2);
        const crossInput = privateInputs.at(-1);
        const crossContext = JSON.stringify(crossInput.messages);
        for (const expected of [privateQuestion, desktopQuestion, desktopAnswer, crossQuestion]) assert.ok(crossContext.includes(expected));
        assert.match(effectivePrompt(crossInput), /当前输入来自.*飞书私聊/);
        if (extraContext) assertNativeContext(crossInput);
        else await screenshot('feishu-workspace-conversation.png');
        console.log('PASS: native Feishu workspace session uses the same conversation for DSH and Feishu input');
      }
      await browser.close(); browser = page = undefined;
    }
    if (extraContext && !contextBefore) {
      const db = new Store(resolve(dir, 'workbench/research.sqlite'));
      try { assert.equal(db.setting('feishu-native-session')?.pinnedByWorkbench, true); } finally { db.close(); }
      unlinkSync(privateReply);
      assert.equal(await sendPrivate(webQuery.user, 'native_search'), webQuery.assistant);
      unlinkSync(privateReply);
      assert.equal(await sendPrivate(feishuReportQuery, 'workbench_read'), '当前工作台未找到近期的公司日报。');
      unlinkSync(privateReply);
      assert.match(await sendPrivate(feishuScheduleQuery, 'workbench_schedule'), /已保存公司日报计划，每天 09:25/);
      const schedule = await (await fetch(status.url + '/api/briefings/schedule?kind=daily')).json();
      assert.equal(schedule.time, '09:25');
      assert.ok(schedule.enabled);
      unlinkSync(privateReply);
      assert.match(await sendPrivate(trackingQuery, 'workbench_tracking'), /后摩智能.*日报 09:25/);
      unlinkSync(privateReply);
      assert.equal(await sendPrivate(sequenceQuery, 'sequential_actions'), sequenceAnswer);
      assert.equal((await (await fetch(status.url+'/api/briefings/schedule?kind=weekly')).json()).time,'09:32');
      console.log('PASS: Feishu updated a real workbench daily schedule and received the saved time');
      overflowHistory = true;
      const prior = (await (await fetch(status.url + '/api/config')).json()).nativeWorkspace.sessionIds;
      unlinkSync(privateReply);
      assert.match(await sendPrivate(privateQuestion, 'failed_compaction'), /^飞书会话压缩失败，已保留原会话。/);
      overflowHistory = false;
      assert.ok(rejectedSummaries > 0);
      assert.equal(privateSession(), id);
      const after = (await (await fetch(status.url + '/api/config')).json()).nativeWorkspace.sessionIds;
      assert.deepEqual(after, prior);
      preservedChat = { setting: 'feishu-native-session', id };
      console.log('PASS: Feishu reported failed compaction and kept the original chat');
    }
    for (const input of privateInputs) {
      assert.equal(Boolean(input.tools?.length), !legacyWorkspaceBefore);
      if (!legacyWorkspaceBefore) assert.equal(input.dsh_session_log, undefined, 'shared chat must not upload raw native logs');
      assert.match(JSON.stringify(input.system), legacyWorkspaceBefore ? /飞书私聊助手/ : /飞书会话助手/);
      for (const privateValue of [privateApp.ownerOpenId, ...(legacyWorkspaceBefore ? [privateCwdFixture, privateInstructionFixture] : [])]) {
        assert.ok(!JSON.stringify(input).includes(privateValue), `private model request included ${privateValue}`);
      }
    }
  }
  const configured = await fetch(`${status.url}/api/feishu-application`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'custom', appId: 'cli_nativeCustom123', appSecret: 'fake-acceptance-secret' }) }); assert.equal(configured.status, 200); assert.ok(!(await configured.text()).includes('fake-acceptance-secret'));
  const submitCompany = () => fetch(`${status.url}/api/industry/tasks`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'native-drive-authorization' }, body: JSON.stringify({ companies: ['后摩智能'], dimensions: ['技术路线'], sources: ['芯东西'], requirements: '真实宿主原生会话验收' }) });
  if (extraContext) {
    // Model an already bound account missing only the optional folder-list
    // scope, then grant it and submit the exact same request key.
    writeFileSync(denyDrive,'');
    const denied=await submitCompany();
    assert.equal(denied.status,428);
    assert.equal((await denied.json()).code,'FEISHU_DRIVE_SCOPE_REQUIRED');
    unlinkSync(denyDrive);
    console.log('PASS: missing Feishu Drive scope blocked research before task creation');
  }
  const response=await submitCompany();
  assert.equal(response.status,202);
  const created=await response.json();
  const task = await until(async () => { const t = (await (await fetch(`${status.url}/api/tasks/${created.id}`)).json()).task; if (t.status === 'failed') throw new Error(t.error); return t.status === 'ready' && t.publication.status === 'published' && t; });
  const db = new DatabaseSync(resolve(dir, 'workbench/research.sqlite'), { readOnly: true }); const bindingMeta = JSON.parse(db.prepare('SELECT body FROM terminals WHERE id=?').get(task.terminalId).body); db.close(); assert.equal(bindingMeta.agentPreset, 'standard', '宿主默认其他模式时，新调研仍明确采用标准模式');
  assert.equal(task.feishuApp.appId, 'cli_nativeCustom123'); assert.match(task.feishuApp.profile, /^research-/); assert.ok(agentCommands.get(bindingMeta.deliveryRequestId).includes('--profile '+task.feishuApp.profile)); assert.equal(bindingMeta.promptPath,undefined); assert.equal(bindingMeta.agentHandoff,true); assert.ok(!JSON.stringify(task).includes('fake-acceptance-secret'));
  assert.equal(task.nativeSession, true); assert.equal(task.terminalMode, false); assert.equal(task.report, null); assert.equal(task.draft, ''); assert.equal(task.cloudOnly, true); assert.ok(task.nativeSessionId);
  const binding = await (await fetch(`${hostURL}/industry-research/session?taskId=${task.id}`, { headers })).json(); assert.equal(binding.sessionId, task.nativeSessionId); assert.equal(task.publication.status, 'published'); assert.ok(modelCalls > 0);
  if (extraContext) {
    assert.deepEqual(reportContextSeen, new Set(requiredContextSources.map(({ name }) => name)),
      'ordinary tool-enabled research must still receive the required tool contexts');
    if (!contextBefore) console.log('PASS: Feishu and desktop accepted host contexts and standard tools; normal research published');
  }
  const research={companies:['后摩智能'],dimensions:['技术路线'],sources:['芯东西'],requirements:''};
  const daily=await (await fetch(status.url+'/api/briefings',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...research,kind:'daily'})})).json();
  const deliveredDaily = await until(async()=>{const t=(await(await fetch(status.url+'/api/tasks/'+daily.id)).json()).task;if(t.status==='failed')throw new Error(t.error);if(t.notification?.status==='failed')throw new Error(t.notification.error);return t.status==='ready'&&t.notification?.status==='sent'&&t;});
  const cloudPath = url => resolve(cloudDir, new URL(url).pathname.split('/').at(-1) + '.json');
  assert.equal(deliveredDaily.queuedSave,undefined);
  assert.equal(deliveredDaily.publication.owner,'agent');
  assert.match(JSON.parse(readFileSync(cloudPath(deliveredDaily.publication.url), 'utf8')).content, /本机原生宿主日报验收正文/);
  // Exercise the same retry endpoint as the workbench button, with a real
  // host session and BOM receipts. Only model/Feishu I/O are deterministic fixtures.
  const retryTask = await (await fetch(status.url+'/api/briefings', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({...research,kind:'daily',requirements:'PLATFORM_RETRY_ACCEPTANCE'}) })).json();
  const failed = await until(async()=>{const t=(await(await fetch(status.url+'/api/tasks/'+retryTask.id)).json()).task;return t.status==='failed'&&t;});
  assert.match(failed.error,/PLATFORM_RETRY_ACCEPTANCE/);
  if(process.argv.includes('--retry-review')) {
    mkdirSync(resolve(root,'artifacts'),{recursive:true});
    writeFileSync(resolve(root,'artifacts/retry-host-review.json'),JSON.stringify({url:status.url,id:failed.id}));
    console.log('WAIT: real native retry task is failed; awaiting the workbench Retry button');
  } else {
    const response=await fetch(status.url+'/api/tasks/'+failed.id+'/retry',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({stage:'research'})});
    assert.equal(response.status,202);assert.ok(['queued','running'].includes((await response.json()).status));
  }
  const recovered=await until(async()=>{const t=(await(await fetch(status.url+'/api/tasks/'+failed.id)).json()).task;return t.status==='ready'&&t;},process.argv.includes('--retry-review')?180000:40000);
  assert.equal(recovered.stage,'done');assert.equal(recovered.error,null);assert.equal(recovered.publication.status,'published');
  assert.equal(recovered.nativeSessionId,failed.nativeSessionId);assert.equal(recovered.runs.length,2);
  assert.deepEqual(recovered.runs.map(r=>r.status),['failed','completed']);assert.notEqual(recovered.terminalId,failed.terminalId);
  const listed=(await(await fetch(status.url+'/api/briefings?kind=daily')).json()).items.find(t=>t.id===recovered.id);
  assert.equal(listed.status,'ready');assert.equal(listed.publication.status,'published');
  console.log('PASS: real host Retry -> new receipt -> ready/done; detail and daily list agree; failed run retained; native session reused');
  if(process.argv.includes('--retry-review')) {
    writeFileSync(resolve(root,'artifacts/retry-host-result.json'),JSON.stringify({status:recovered.status,stage:recovered.stage,listStatus:listed.status,runs:recovered.runs.map(r=>r.status),sameSession:recovered.nativeSessionId===failed.nativeSessionId}));
    // Keep the actual completed card available for visual inspection.
    await until(()=>existsSync(resolve(root,'artifacts/retry-host-reviewed.flag')),180000);
  }
  const scheduleBody={daily:'09:00',weekly:'09:00',weekday:5,enabled:true,research};
  const scheduled=await fetch(status.url+'/api/briefings/schedule',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(scheduleBody)});assert.equal(scheduled.status,200,await scheduled.text());
  const stopped=await fetch(status.url+'/api/briefings/schedule',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({...scheduleBody,enabled:false})});assert.equal(stopped.status,200);
  const group=(await(await fetch(status.url+'/api/config')).json()).nativeWorkspace;assert.equal(group.title,'dsh-follow');for(const id of [task.nativeSessionId,daily.nativeSessionId??(await(await fetch(status.url+'/api/tasks/'+daily.id)).json()).task.nativeSessionId,(await(await fetch(status.url+'/api/briefings/schedule')).json()).sessionId])assert.ok(group.sessionIds.includes(id),'all plugin sessions must be attached to the real host workspace');
  console.log('PASS: FR02 真实宿主日报原生会话、全量信息库联动回执、官方 Schedule 创建与停用');
  parallelGate=new Promise(done=>{releaseParallel=done;});
  const batch=await Promise.all([1,2,3].map(n=>fetch(status.url+'/api/industry/tasks',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...research,requirements:'并行宿主验收'+n})}).then(async r=>{assert.equal(r.status,202);return r.json();})));
  await until(async()=>{const tasks=await Promise.all(batch.map(t=>fetch(status.url+'/api/tasks/'+t.id).then(r=>r.json()).then(v=>v.task)));if(tasks.some(t=>t.status==='failed'))throw new Error(tasks.find(t=>t.status==='failed').error);return tasks.every(t=>t.status==='ready');});parallelGate=null;
  assert.equal(parallelSeen.size,3);console.log('PASS: PRD815 三个真实宿主原生会话同时进入模型，增量均持久化并按文档完成交付');

  if (process.argv.includes('--browser')) {
    browser = await chromium.launch({ headless: true }); page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN' });
    let blockStartup = true; await page.route('**/industry-research/status', route => blockStartup ? new Promise(() => {}) : route.continue());
    await page.goto(launchURL);
    const preview = page.getByRole('button', { name: /^(Continue|继续)$/, exact: true }); try { await preview.waitFor({ state: 'visible', timeout: 5000 }); await preview.click(); } catch {}
    await page.getByRole('button', { name: '资讯追踪平台', exact: true }).click({ timeout: 25000 });
    await page.getByRole('alert').filter({ hasText: '连接宿主超时' }).waitFor({ timeout: 12000 }); blockStartup = false; await page.getByRole('button', { name: '重新连接资讯追踪平台', exact: true }).click();
    const workbench = page.frameLocator('iframe[title="资讯追踪平台"]');
    await workbench.getByRole('button', { name: /^公司档案\s*\d+$/ }).click();
    await workbench.getByRole('tab', { name: '历史 AI 任务' }).click();
    const card = workbench.locator('#task-card-' + task.id);
    const callsBeforeOpen = modelCalls;
    const launcher = workbench.getByRole('button', { name: '让AI修复问题', exact: true });
    await page.screenshot({path:resolve(root,'artifacts/repair-workbench.png')});
    await launcher.click();
    const helper = page.getByRole('region', { name: '资讯追踪平台原生对话', exact: true });
    await helper.getByRole('heading', { name: '让AI修复问题', exact: true }).waitFor();
    await helper.locator('[contenteditable="true"]').last().waitFor();
    await helper.locator('.rw-topbar > .rw-back:first-child').click();
    await card.waitFor();
    assert.equal(modelCalls, callsBeforeOpen, 'opening the pinned chat must not call a model');
    await launcher.click();
    const composer = helper.locator('[contenteditable="true"]').last();
    await composer.fill('测试修复会话首轮消息');
    await composer.press('Enter');
    await helper.getByText('已收到修复会话首轮消息', {exact:true}).waitFor();
    await page.screenshot({path:resolve(root,'artifacts/repair-chat.png')});
    await helper.locator('.rw-topbar > .rw-back:first-child').click();
    console.log('PASS: 打开置顶会话无需请求模型，首轮对话正常，从左上角返回原任务列表');
    await card.getByRole('button', { name: /继续会话/ }).click();
    await page.getByRole('region', { name: '资讯追踪平台原生对话', exact: true }).waitFor();
    await page.locator('[contenteditable="true"]').last().waitFor();
    assert.equal(await page.getByRole('button', { name: '调研报告', exact: true }).count(), 0);
    await page.getByRole('link', { name: '打开飞书报告', exact: true }).waitFor();
    await page.locator('[contenteditable="true"]').last().fill('针对这份报告补充解释，不重新调研。');
    await page.locator('[contenteditable="true"]').last().press('Enter'); await until(() => followUpObserved);
    mkdirSync(resolve(root, 'artifacts'), { recursive: true }); await page.screenshot({ path: resolve(root, 'artifacts/embedded-native-chat.png'), fullPage: true });
    await page.getByRole('region', { name: '资讯追踪平台原生对话', exact: true }).getByRole('button', { name: '返回', exact: true }).click();
    await workbench.getByRole('button', { name: /^公司档案\s*\d+$/ }).click();
    await workbench.getByRole('tab', { name: '历史 AI 任务' }).click(); await card.waitFor(); await workbench.getByRole('button', { name: /^公司档案\s*\d+$/ }).click(); await workbench.getByRole('link', { name: '后摩智能' }).waitFor();
    const after = (await (await fetch(`${status.url}/api/tasks/${task.id}`)).json()).task;
    assert.equal(after.nativeSessionId, task.nativeSessionId); assert.equal(after.runs.length, 1); assert.equal(after.report, null);
    assert.ok(readdirSync(bindingMeta.cwd).every(name => !name.startsWith('report-')));

    const englishPage = await browser.newPage({ locale:'en-US', viewport:{width:1200,height:860} });
    await englishPage.goto(launchURL);
    const consent = englishPage.getByRole('button', {name:/^(Continue|继续)$/});
    if (await consent.waitFor({timeout:5000}).then(()=>true,()=>false)) await consent.click();
    await englishPage.getByRole('button', {name:'News Tracker', exact:true}).click({timeout:25000});
    await englishPage.frameLocator('iframe[title="News Tracker"]').getByRole('button', {name:'Track a topic',exact:true}).waitFor();
    await englishPage.close();
    console.log('PASS: DSH English sidebar and embedded workbench');
    console.log('PASS: 真实 DSH 工作台内嵌原生消息与输入框、绑定前置检查、飞书报告卡片、无本地报告/详情页、会话追问和返回首页通过');
  }
  console.log('PASS: 真实 DSH 宿主插件 → Session Controller → 本机模拟模型 → 飞书链接回执 → 原生会话绑定；未启动 TUI/PTY，未调用外部模型');
}
