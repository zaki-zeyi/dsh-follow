import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.mjs';
import { ResearchService } from '../server/service.mjs';
import { parseAgentDelivery } from '../server/agent-delivery.mjs';
import { waitCloudDelivery } from '../server/cloud-research.mjs';
import { legacyGapReceipt } from '../server/gap-recovery.mjs';
import { analysisLibrary, analysisTaskCards } from '../server/analysis.mjs';

const url = 'https://example.feishu.cn/docx/Report';
const index = 'https://example.feishu.cn/docx/Index';
const dimensions = ['技术路线'];
function fixture(t, analysis = false) {
  const dir = mkdtempSync(join(tmpdir(), 'gap-recovery-'));
  const store = new Store(':memory:');
  const service = new ResearchService(store, null, null, { mode:'native' });
  const app = { mode:'default' };
  const root = {rootName:'测试',folderToken:'root'};
  store.saveSetting('feishu', root);
  const now = new Date().toISOString(), terminalId = randomUUID();
  const task = {
    id:randomUUID(), terminalId, nativeSessionId:'session', nativeSession:true, cloudOnly:true,
    feishuRoot:root, feishuApp:app, createdAt:now, status:'failed', stage:'research',
    publication:{status:'pending', owner:'agent', target:'feishu'},
    runs:[{id:randomUUID(),terminalId,sessionId:'session',status:'failed',failedTurnSequence:1,endedAt:now}],
    ...(analysis ? {analysis:{companies:['甲公司','乙公司'],dimensions},
      previousDelivery:{待核对文档:url}, error:'资料不足公司必须属于本次选择范围'} :
      {industry:{companies:['甲公司'],dimensions}, error:'本轮未交付有效的完成回执，请在原会话核对结果'}),
  };
  const meta = {id:terminalId,taskId:task.id,agent:'dsh-native',agentHandoff:true,sessionId:'session',
    activity:'waiting_input',turnSequence:1,lastTurnReason:'completed',lastTurnCompletedAt:now,
    deliveryPath:join(dir,'delivery.json'),deliveryRequestId:randomUUID()};
  const report = {title:'友商分析',url,...task.analysis,updatedAt:now,insufficient:['甲公司','双方均未披露完整规格']};
  const companies = [{name:'甲公司',url,dimensions}];
  const receipt = {requestId:meta.deliveryRequestId,folderToken:'root',url,...(analysis ?
    {status:'published',analysisFolderToken:'analysis',analysisManifestUrl:index,report} :
    {status:'partial',libraryFolderToken:'library',manifestUrl:index,companies})};
  writeFileSync(meta.deliveryPath, JSON.stringify(receipt));
  store.save(task);
  store.saveTerminal(meta);
  const reads = [], notices = [];
  service.binding = {applicationSnapshot:()=>app,requireBound:async()=>({openId:'owner'})};
  const documents = {
    async files(){return [{token:'Report'},{token:'Index'}];},
    async read(_,link) {
      reads.push(link);
      return {content:link === url ? '已核对正文，部分资料不足' :
        JSON.stringify(analysis ? {reports:[report]} : {companies:[{...companies[0],updatedAt:now}]})};
    },
  };
  service.queuedSaves = {documents,close(){}};
  service.notifyReportCompletion = async () => notices.push('sent');
  t.after(async()=>{await service.close();store.close();rmSync(dir,{recursive:true,force:true});});
  return {store,service,task,meta,receipt,documents,reads,notices};
}

test('公司原生会话将有档案与索引的 partial 回执送交核验，缺少链接、错误回执和其他类型不能转成功', async t => {
  const {store,task,meta,receipt} = fixture(t);
  store.save({...task,status:"running"});
  const result = await waitCloudDelivery({store,get:id=>store.terminal(id)},meta,{signal:new AbortController().signal});
  assert.equal(result.cloudDelivery.status,'published');
  assert.equal(result.cloudDelivery.partial,true);
  for (const changes of [{url:undefined},{libraryFolderToken:undefined},{error:'写入失败'},{noUpdates:true},{url:'https://example.org/docx/Report'}]) {
    assert.throws(()=>parseAgentDelivery(JSON.stringify({...receipt,...changes}),task));
  }
  assert.throws(()=>parseAgentDelivery(JSON.stringify(receipt),{topic:{}}));
  assert.throws(()=>parseAgentDelivery(JSON.stringify(receipt)));
});

for (const analysis of [false,true]) test((analysis?'友商分析':'公司档案') + '启动后只读复核旧误判，恢复完成且不发消息、不新增执行', async t => {
  const {service,store,task,notices,reads} = fixture(t,analysis);
  service.recover();
  await Promise.all(service.gapChecks.values());
  const updated = service.require(task.id);
  assert.equal(updated.status,'ready');
  assert.equal(updated.error,null);
  assert.equal(updated.publication.url,url);
  assert.deepEqual(updated.runs.map(r=>r.status),['completed']);
  assert.deepEqual(updated.newReportUrls,[]);
  assert.equal(updated.notification,undefined);
  if (analysis) {
    const {feishuRoot:root,feishuApp:app} = task;
    const {reports,tasks} = analysisTaskCards(store,analysisLibrary(store,root,app),root,app);
    assert.equal(tasks.length,0);
    assert.equal(reports.length,1);
    assert.equal(reports[0].status,'ready');
    assert.deepEqual(reports[0].insufficient,['甲公司']);
    assert.deepEqual(reports[0].insufficientReasons,['双方均未披露完整规格']);
  } else assert.equal(updated.publication.partial,true);
  service.recover();
  assert.deepEqual(reads,[url,index]);
  assert.deepEqual(notices,[]);
});

test('友商分析重试将无更新写成状态时，只复核原报告并保留资料缺口', async t => {
  const {service,store,task,meta,receipt,notices} = fixture(t,true);
  task.error = '本轮未交付有效的完成回执，请在原会话核对结果';
  store.save(task);
  const text = JSON.stringify({...receipt,status:'noUpdates'});
  writeFileSync(meta.deliveryPath,text);
  assert.throws(()=>parseAgentDelivery(text,{...task,previousDelivery:undefined}));
  assert.throws(()=>parseAgentDelivery(text,{...task,previousDelivery:{待核对文档:index}}));
  assert.throws(()=>parseAgentDelivery(JSON.stringify({...receipt,status:'noUpdates',report:undefined}),task));
  await service.recheckGap(task);
  const updated = service.require(task.id);
  assert.equal(updated.status,'ready');
  assert.equal(updated.publication.noUpdates,true);
  assert.deepEqual(updated.analysisReport.insufficientReasons,['双方均未披露完整规格']);
  assert.deepEqual(updated.newReportUrls,[]);
  assert.deepEqual(notices,[]);
});

test('历史核验只接受原轮次、原文档、原账号及有效索引，核验期间继续会话也不覆盖', async t => {
  const {service,store,task,meta,documents,notices} = fixture(t,true);
  for (const changes of [{status:'interrupted'},{previousDelivery:{}},{error:'其他错误'},{terminalId:randomUUID()}])
    assert.equal(legacyGapReceipt({...task,...changes},meta),undefined);
  for (const changes of [{turnSequence:2},{lastTurnReason:'aborted'},{deliveryRequestId:randomUUID()},{activity:'working'}])
    assert.equal(legacyGapReceipt(task,{...meta,...changes}),undefined);
  const read = documents.read;
  service.binding.applicationSnapshot = () => ({mode:'custom',appId:'changed'});
  await service.recheckGap(task);
  assert.equal(service.require(task.id).status,'failed');
  service.binding.applicationSnapshot = () => task.feishuApp;
  documents.read = async () => ({content:'{"reports":[]}'});
  await service.recheckGap(task);
  assert.equal(service.require(task.id).status,'failed');
  documents.read = async (...args) => {
    store.saveTerminal({...meta,turnSequence:2,activity:'working'});
    return read(...args);
  };
  await service.recheckGap(task);
  assert.equal(service.require(task.id).status,'failed');
  assert.deepEqual(notices,[]);
});

test('本轮报告已保存，索引未收录且部分对比维度无资料仍完成，未验证索引不写入缓存',async t=>{
  const {service,store,task,meta,receipt,documents}=fixture(t,true);
  task.status='running';
  task.analysis.dimensions=[...dimensions,'产品路线'];
  store.save(task);
  documents.read=async (_,link)=>({content:link===url?'报告正文。部分资料无法核实。':'{"reports":[]}'});
  await service.acceptHandoff(task,meta,receipt);
  const result=service.require(task.id);
  assert.equal(result.status,'ready');
  assert.equal(result.publication.url,url);
  assert.equal(result.publication.analysisManifestUrl,undefined);
  assert.ok(!analysisLibrary(store,task.feishuRoot,task.feishuApp).manifestUrl);
});

test('本轮已交付公司文档即完成，只登记实际生成的档案',async t=>{
  const {service,store,task,meta,receipt}=fixture(t);
  task.status='running';
  task.industry.companies.push('乙公司');
  store.save(task);
  delete receipt.manifestUrl;
  await service.acceptHandoff(task,meta,parseAgentDelivery(JSON.stringify(receipt),task));
  const result=service.require(task.id);
  assert.equal(result.status,'ready');
  assert.deepEqual(result.publication.companies.map(c=>c.name),['甲公司']);
});

test('友商分析缺少描述字段时，须在目标目录读到实际报告才能补齐元信息',async t=>{
  const {service,store,task,meta,receipt,reads}=fixture(t,true);
  task.status='running';
  store.save(task);
  delete receipt.report;
  delete receipt.analysisManifestUrl;
  await service.acceptHandoff(task,meta,receipt);
  assert.deepEqual(reads,[url]);
  assert.equal(service.require(task.id).analysisReport.url,url);
});
