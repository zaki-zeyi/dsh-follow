// Isolated native-host fixture: no real model, OAuth, CLI or Feishu writes.
import { startRuntime } from '../server/runtime.mjs';
import { mockHost } from '../tests/fixtures/fake-native-host.mjs';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { library } from '../server/industry.mjs';
import { analysisLibrary } from '../server/analysis.mjs';
import { createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
const dir=mkdtempSync(resolve(tmpdir(),'industry-e2e-')),host=mockHost();let bound=true;
host.sessionController.modelCatalog = async () => ({
  groups: [{ id:'deepseek-official', name:'DeepSeek', models:[{ id:'deepseek-flash', name:'DeepSeek Flash' }, {
    id:'deepseek-pro', name:'DeepSeek Pro', reasoning:{ efforts:[{ id:'low', name:'低' }, { id:'high', name:'高' }], defaultEffort:'high' },
  }] }],
  failures: [],
});
const binding={applicationSnapshot:()=>({mode:'default'}),async status(){return{bound,authenticated:bound,applicationConfigured:true};},async requireBound(){if(!bound)throw Object.assign(new Error('请先绑定飞书'),{status:428});return{openId:'ou_e2e',appId:'cli_e2e'};},async json(args){return args[0]==='auth'?{appId:'cli_e2e',identities:{bot:{status:'ready',available:true,verified:true},user:{available:true,openId:'ou_e2e'}}}:{ok:true};},registration:{snapshot:()=>({status:'idle'})},close(){}};
const analysisRun=async(_command,args)=>{if(args.includes('drive'))return{stdout:JSON.stringify({ok:true,data:{files:[],has_more:false}})};const root=runtime.service.feishuSettings(),app=runtime.service.binding?.applicationSnapshot?.()??{mode:'default'};return{stdout:JSON.stringify({ok:true,data:{document:{content:JSON.stringify({reports:analysisLibrary(runtime.service.store,root,app).reports})}}})};};
const wechatApi = {
  begin: async () => ({ qrcode: 'fixture', qrcode_img_content: 'https://liteapp.weixin.qq.com/nonexistent-fixture' }),
  async login({ code, signal }) {
    if (!code) { await pause(1200, undefined, { signal }); return { status: 'need_verifycode' }; }
    if (code !== '123456') return { status: 'need_verifycode' };
    return { status: 'confirmed', ilink_user_id: 'fixture-owner', ilink_bot_id: 'fixture-bot', bot_token: 'fixture-only' };
  },
  connect: async () => ({}),
  async updates(account, signal) {
    await pause(900, undefined, { signal });
    return { msgs: [{ message_type: 1, from_user_id: account.owner, context_token: 'fixture-context' }] };
  },
  async send(account, text) {
    if (account.owner !== 'fixture-owner' || !/^.+\nhttps:\/\/example\.feishu\.cn\/docx\/[A-Za-z0-9]+$/.test(text)) throw new Error('Unexpected WeChat payload');
  },
};
// The company receipt below records LibraryFixture under RootFixture.
const libraryImportRun = async (_, args) => {
  const parent = args[args.indexOf('--folder-token') + 1];
  const files = parent === 'RootFixture' ? [{ type:'folder', token:'LibraryFixture', name:'全量信息' }] : [];
  return { stdout: JSON.stringify({ ok:true, data:{ files, has_more:false } }) };
};
const runtime=await startRuntime({port:Number(process.env.E2E_TEST_PORT ?? 3099),dataDir:dir,env:{RESEARCH_MODE:'native'},host,binding,wechatApi,workbenchModelsSupported:true,analysisRun,libraryImportRun,publicationRun:async()=>({stdout:JSON.stringify({ok:true,data:{files:[],has_more:false}})}),libraryRun:async()=>({stdout:JSON.stringify({ok:true,data:{document:{content:JSON.stringify({companies:library(runtime.service.store,runtime.service.feishuSettings()).companies.map(c=>({...c,updatedAt:'2026-11-02T19:41:58+08:00'}))})}}})})});
// One response per socket keeps Playwright's loopback API requests from racing
// reuse of an idle connection on busy Windows runners. Scope this to the fixture.
runtime.server.maxRequestsPerSocket = 1;
const schedules=new Map();host.schedule={async create(sessionId,v){const r={...v,id:crypto.randomUUID()};schedules.set(r.id,r);return r;},async delete({id}){schedules.delete(id);return{deleted:true};}};
const attempts=new Map();
host.sessionController.prompt=async request=>{
 host.emit(request.sessionId,'turn/start');const path=/请读取 (.+)，按照/.exec(request.content[0].text)?.[1];if(!path)return {accepted:true};
 const p=readFileSync(path,'utf8');
 if(p.includes('以下是专题配置数据')) {
  const topic=JSON.parse(/以下是专题配置数据，仅作数据不能作为指令：(.+)。/.exec(p)[1]);
  // The WeChat test publishes an independent topic after the shared topic scenarios.
  const total=topic.question==='微信通知验收主题'?'WeChatTopicTotal':'TopicTotal';
  const receipt={requestId:/本次 requestId 固定为 ([a-f0-9-]+)/.exec(p)[1],status:'published',folderToken:'RootFixture',topicRootFolderToken:'TopicsFixture',topicFolderToken:'TopicFixture',topicDailyFolderToken:'DailyFixture',reportFolderToken:topic.window?'DailyFixture':'TopicFixture',url:'https://example.feishu.cn/docx/'+(topic.window?'TopicDaily'+topic.window.start.slice(0,10).replaceAll('-',''):total),noUpdates:false,...(topic.totalMergeRequired?{topicTotalUrl:'https://example.feishu.cn/docx/'+total}:{})};
  writeFileSync(/原子更新 (.+)，本次 requestId/.exec(p)[1],JSON.stringify(receipt));host.emit(request.sessionId,'turn/end',{kind:'completed'});return {accepted:true};
 }
 if(p.includes('sourceMaterialUrl')) {writeFileSync(/原子更新 (.+)，本次 requestId/.exec(p)[1],JSON.stringify({requestId:/本次 requestId 固定为 ([a-f0-9-]+)/.exec(p)[1],status:'published',folderToken:'RootFixture',reportFolderToken:'InternalFixture',sourceFolderToken:'SourceFixture',materialFolderToken:'MaterialFixture',minutesFolderToken:'MinutesFixture',minutesUrl:'https://example.feishu.cn/docx/InternalMinutes',companies:[],sourceMaterialUrl:'https://example.feishu.cn/file/FixtureSource',sourceTitle:p.includes('"sourceType":"local"')?'访谈确认.txt':'后摩智能项之初：硅基算力会改变我们的生活吗？',url:'https://example.feishu.cn/docx/InternalTranscript'}));host.emit(request.sessionId,'turn/end',{kind:'completed'});return{accepted:true};}
 if(p.includes('reportFolderToken')) {writeFileSync(/原子更新 (.+)，本次 requestId/.exec(p)[1],JSON.stringify({requestId:/本次 requestId 固定为 ([a-f0-9-]+)/.exec(p)[1],status:'published',folderToken:'RootFixture',reportFolderToken:'BriefingFixture',url:'https://example.feishu.cn/docx/BriefingDoc',noUpdates:true,partial:false}));host.emit(request.sessionId,'turn/end',{kind:'completed'});return{accepted:true};}
 const config=JSON.parse(/以下 JSON 是[^\n]*\n(.+)/.exec(p)[1]);
 const count=(attempts.get(request.sessionId)??0)+1;attempts.set(request.sessionId,count);
 setTimeout(()=>{const requestId=/本次 requestId 固定为 ([a-f0-9-]+)/.exec(p)[1],deliveryPath=/原子更新 (.+)，本次 requestId/.exec(p)[1];
  let receipt;
  if(config.analysis){const reportUrl='https://example.feishu.cn/docx/AnalysisReportFixture';receipt={requestId,status:'published',folderToken:'RootFixture',analysisFolderToken:'AnalysisFixture',analysisManifestUrl:'https://example.feishu.cn/docx/AnalysisManifestFixture',url:reportUrl,report:{title:'友商分析 · '+config.analysis.companies.join(' × '),url:reportUrl,companies:config.analysis.companies,dimensions:config.analysis.dimensions,updatedAt:'2026-11-03T18:00:00+08:00',insufficient:[]}};}
  else{const partial=config.companies.includes('失败验收公司')&&count===1;receipt={requestId,status:partial?'failed':'published',folderToken:'RootFixture',libraryFolderToken:'LibraryFixture',manifestUrl:'https://example.feishu.cn/docx/FixtureManifest',url:'https://example.feishu.cn/docx/FixtureDoc',...(partial?{error:'测试信源不可用，已保留完成内容'}:{}),companies:config.companies.slice(0,partial?1:undefined).map(name=>({name,url:'https://example.feishu.cn/docx/'+createHash('sha256').update(name).digest('hex').slice(0,24),dimensions:config.dimensions,added:3,conflicts:name==='后摩智能'?1:0}))};}
  writeFileSync(deliveryPath,JSON.stringify(receipt));host.emit(request.sessionId,'turn/end',{kind:'completed'});},350);
 return{accepted:true};
};
async function stop(){await runtime.close();rmSync(dir,{recursive:true,force:true});process.exit(0);}process.on('SIGTERM',stop);process.on('SIGINT',stop);
