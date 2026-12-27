import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {waitCloudDelivery} from '../server/cloud-research.mjs';

function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'receipt-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const meta={id:'t',sessionId:'s',taskId:'a',deliveryRequestId:crypto.randomUUID(),agentHandoff:true,
    targetFolderToken:'root',deliveryPath:join(dir,'receipt.json'),activity:'waiting_input',
    lastTurnReason:'completed',lastTurnCompletedAt:'now',turnSequence:1};
  const task={terminalId:'t',nativeSessionId:'s',status:'running'};
  const receipt={status:'published',folderToken:'root',requestId:meta.deliveryRequestId,url:'https://example.feishu.cn/docx/TestAgentReport'};
  const write=value=>writeFileSync(meta.deliveryPath,typeof value==='string'?value:JSON.stringify(value));
  const prompts=[];
  const sessions={store:{get:()=>task,saveTerminal(){}},get:()=>({...meta}),send:async(id,text)=>{
    assert.equal(id,meta.id); prompts.push(text); meta.turnSequence++;
  }};
  sessions.store.saveTerminal=state=>{meta.receiptTrace=state.receiptTrace;};
  let now=0;
  const run=(options={})=>waitCloudDelivery(sessions,meta,{signal:new AbortController().signal,now:()=>now,
    pause:async ms=>{now+=ms;options.tick?.(now);},beforeSupplement:async()=>{},...options});
  return {run,meta,task,receipt,write,prompts};
}

test('最后一次轮询收到回执，不追加指令',async t=>{
  const f=fixture(t);
  f.write('{');
  await f.run({tick:ms=>{if(ms===5000)f.write(f.receipt);}});
  assert.deepEqual(f.prompts,[]);
  assert.equal(f.meta.receiptTrace.method,'delayed_read');
  assert.equal(f.meta.receiptTrace.error,'invalid_json');
  assert.equal(f.meta.receiptTrace.wait,5000);
});

test('仅兼容整体 JSON 代码块和无冲突别名',async t=>{
  const f=fixture(t);
  const {requestId,url}=f.receipt;
  f.write('```json\n'+JSON.stringify({request_id:requestId,document_url:url,folder_token:'root',status:'published',partial:null})+'\n```');
  assert.equal((await f.run()).cloudDelivery.requestId,requestId);
  assert.equal(f.meta.receiptTrace.method,'format_repair');
  f.write({...f.receipt,request_id:crypto.randomUUID()});
  await assert.rejects(f.run(),/回执/);
  assert.equal(f.meta.receiptTrace.error,'request_mismatch');
  assert.deepEqual(f.prompts,[]);
});

test('两轮补交后仍无结果即失败，不算调研重试耗尽',async t=>{
  const f=fixture(t);
  await assert.rejects(f.run(),e=>!e.supplements && /回执/.test(e.message));
  assert.equal(f.prompts.length,2);
  assert.equal(f.meta.receiptTrace.wait,15000);
  assert.equal(f.meta.receiptTrace.count,2);
});

test('兜底只接收待远程核验的本次链接，未完成状态不能推断成功',async t=>{
  const f=fixture(t);
  f.write({...f.receipt,status:undefined});
  const report=await f.run();
  assert.equal(report.requireReadback,true);
  assert.equal(f.meta.receiptTrace.method,'feishu_readback');
  f.write({...f.receipt,status:'publishing'});
  await assert.rejects(f.run(),/回执/);
});

test('补交前重新检查会话、账号、取消信号和晚到回执',async t=>{
  const f=fixture(t), controller=new AbortController();
  await assert.rejects(f.run({beforeSupplement:async()=>{throw Error('账号');}}),/账号/);
  await assert.rejects(f.run({signal:controller.signal,beforeSupplement:async()=>controller.abort()}),{name:'AbortError'});
  await assert.rejects(f.run({beforeSupplement:async()=>{f.meta.turnSequence++;}}),/会话/);
  assert.equal((await f.run({beforeSupplement:async()=>f.write(f.receipt)})).cloudDelivery.url,f.receipt.url);
  assert.deepEqual(f.prompts,[]);
});

test('双重编码只解开一层，仍校验原请求及目录，格式错误只记录限定字段',async t=>{
  const good=fixture(t);
  good.write(JSON.stringify(JSON.stringify(good.receipt)));
  assert.equal((await good.run()).cloudDelivery.url,good.receipt.url);
  assert.equal(good.meta.receiptTrace.method,'format_repair');
  const wrong=fixture(t);
  wrong.write(JSON.stringify(JSON.stringify({...wrong.receipt,folderToken:'foreign'})));
  await assert.rejects(wrong.run(),{diagnosticCause:'DIRECTORY_MISMATCH'});
  assert.equal(wrong.meta.receiptTrace.last,'folder_mismatch');
  const invalid=fixture(t);
  invalid.write({...invalid.receipt,url:'https://untrusted.invalid/private'});
  await assert.rejects(invalid.run());
  assert.equal(invalid.meta.receiptTrace.invalidField,'url');
  assert.ok(invalid.prompts.every(p=>p.includes('核对字段 url')&&!p.includes('untrusted')));
});

test('只规范化完整飞书链接的单层包装，强制回读且不重新调研',async t=>{
  for(const wrap of [s=>'[打开报告]('+s+')',s=>'<'+s+'>',s=>'`'+s+'`',s=>' '+s+' ']) {
    const f=fixture(t);
    f.write({...f.receipt,url:wrap(f.receipt.url)});
    const result=await f.run();
    assert.equal(result.requireReadback,true);
    assert.equal(result.cloudDelivery.url,f.receipt.url);
    assert.equal(f.meta.receiptTrace.urlNormalized,true);
    assert.equal(f.prompts.length,0);
  }
});

test('回执 URL 不从正文猜测，不接受其他主机、目录、混合链接或凭据',async t=>{
  for(const [url,kind] of [
    ['[文档](https://private.invalid/docx/id)','host'], ['https://private@a.feishu.cn/docx/b','host'],
    ['https://a.feishu.cn/drive/folder/private','path'],['报告 https://a.feishu.cn/docx/private','syntax'],
    ['[A](https://a.feishu.cn/docx/a)[B](https://a.feishu.cn/docx/b)','syntax'],[{},'type']
  ]) {
    const f=fixture(t);f.write({...f.receipt,url});
    await assert.rejects(f.run());
    assert.equal(f.meta.receiptTrace.urlIssue,kind);
    assert.ok(f.prompts.every(p=>p.includes('完整 HTTPS 链接')&&!p.includes('private')));
    assert.doesNotMatch(JSON.stringify(f.meta.receiptTrace),/private/);
  }
});

test('只修复可确定的域名尾点、路径分隔和标点，保留原标识及查询，强制回读',async t=>{
  for (const [url,expected,detail] of [
    ['https://example.feishu.cn./docx/a_B-8','https://example.feishu.cn/docx/a_B-8','trailing_dot'],
    ['https://a.larksuite.com//wiki//DocToken?from=A#sec','https://a.larksuite.com/wiki/DocToken?from=A#sec','extra_slash'],
    ['https://example.feishu.cn/docs/AB。','https://example.feishu.cn/docs/AB','punctuation'],
    ['“https://example.feishu.cn/docx/Test”','https://example.feishu.cn/docx/Test',undefined],
  ]) {
    const f=fixture(t);
    f.write({...f.receipt,url});
    const result=await f.run();
    assert.equal(result.requireReadback,true);
    assert.equal(result.cloudDelivery.url,expected);
    assert.equal(f.meta.receiptTrace.urlDetail,detail);
    assert.equal(f.prompts.length,0);
  }
  const company=fixture(t);
  company.task.industry={companies:['A']};
  company.write({...company.receipt,libraryFolderToken:'lib',companies:[{name:'A',url:company.receipt.url+'。',dimensions:['经营']}]});
  const result=await company.run();
  assert.equal(result.requireReadback,true);
  assert.equal(result.cloudDelivery.companies[0].url,company.receipt.url);
});

test('无效链接分类只留下枚举，原会话补交不得借用其他网址或泄露内容',async t=>{
  for (const [url,detail] of [
    ['https://private.feishu.cn.other.example/docx/private','domain'],
    ['https://private。feishu.cn/docx/private','domain'],
    ['https://@a.feishu.cn/docx/private','credentials'],
    ['https://a.feishu.cn:9000/docs/private','port'],
    ['https://a.feishu.cn/drive/folder/private','folder'],
    ['https://a.feishu.cn/share/base/private','share'],
    ['https://private.feishu.cn/docx/','no_token'],
    ['https://a.feishu.cn/drive/../docx/private','unsupported_path'],
    ['https://a.feishu.cn/docx/private?url=https://a.feishu.cn/docx/other',undefined],
  ]) {
    const f=fixture(t);f.write({...f.receipt,url});
    await assert.rejects(f.run());
    assert.equal(f.meta.receiptTrace.urlDetail,detail);
    assert.equal(f.prompts.length,2);
    assert.doesNotMatch(JSON.stringify([f.meta.receiptTrace,f.prompts]),/private/);
    if (detail==='folder') assert.match(f.prompts[0],/指向目录/);
  }
});

test('截止时最后核对原回执，只有同一轮、同一请求且已结束的会话可进入文档验收',async t=>{
  const f=fixture(t);
  const result=await f.run({timeoutMs:100,tick:()=>f.write(f.receipt)});
  assert.deepEqual(result.cloudDelivery,f.receipt);
  assert.equal(f.meta.receiptTrace.method,'delayed_read');
  assert.equal(f.prompts.length,0);
  const replaced=fixture(t);
  await assert.rejects(replaced.run({timeoutMs:100,tick:()=>{
    replaced.write(replaced.receipt);replaced.meta.turnSequence++;
  }}),{code:'DELIVERY_TIMEOUT'});
  const other=fixture(t);
  await assert.rejects(other.run({timeoutMs:100,tick:()=>other.write({...other.receipt,requestId:crypto.randomUUID()})}),
    {code:'DELIVERY_TIMEOUT'});
  assert.equal(other.meta.receiptTrace.timeout.receipt,'invalid');
});

test('超时后自动重试前发现同一任务的迟到回执，停止重做但不标记交付成功',async t=>{
  const {ScheduledRecovery}=await import('../server/scheduled-recovery.mjs');
  const f=fixture(t);
  await assert.rejects(f.run({timeoutMs:100}),{code:'DELIVERY_TIMEOUT'});
  const task={...f.task,id:f.meta.taskId,status:'failed',nativeSession:true,cloudOnly:true,publication:{status:'pending'},
    reportRetry:{state:'waiting'}};
  let saves=0;
  const recovery=new ScheduledRecovery({store:{terminal:()=>f.meta},save:()=>saves++});
  assert.equal(recovery.holdUnverifiedDelivery(task),false);
  f.write({...f.receipt,requestId:crypto.randomUUID()});
  assert.equal(recovery.holdUnverifiedDelivery(task),false);
  f.write(f.receipt);
  assert.equal(recovery.holdUnverifiedDelivery(task),true);
  assert.equal(task.reportRetry.reason,'delivery_unverified');
  assert.equal(task.publication.status,'pending');
  assert.equal(task.status,'failed');
  assert.equal(recovery.holdUnverifiedDelivery(task),false);
  assert.equal(saves,1);
});

test('目录不符的日报保存停止原因，重启调度不会再次入队',async t=>{
  const {ScheduledRecovery}=await import('../server/scheduled-recovery.mjs');
  const f=fixture(t);
  f.write({...f.receipt,folderToken:'wrong'});
  const error=await f.run().then(()=>assert.fail('应停止交付'),e=>e);
  const task={...f.task,id:'a',scheduled:true,topic:{window:{}},nativeSession:true,cloudOnly:true,status:'failed'};
  new ScheduledRecovery({}).prepare(task,error);
  assert.deepEqual(task.reportRetry,{state:'stopped',attempts:0,reason:'directory_mismatch'});
  const restarted=new ScheduledRecovery({});
  restarted.track(structuredClone(task));
  assert.equal(restarted.pending.size,0);
  assert.equal(restarted.deadlines.size,0);
  const queued={...task,publication:{status:'pending'},reportRetry:{state:'waiting',attempts:0}};
  const existing=new ScheduledRecovery({store:{terminal:()=>f.meta},save:row=>existing.track(row)});
  existing.track(queued);
  assert.equal(existing.pending.size,1);
  assert.equal(existing.holdUnverifiedDelivery({...queued,nativeSessionId:'different'}),false);
  assert.equal(existing.holdUnverifiedDelivery(queued),true);
  assert.equal(queued.reportRetry.reason,'directory_mismatch');
  assert.equal(existing.pending.size,0);
  assert.deepEqual(f.prompts,[]);
});
