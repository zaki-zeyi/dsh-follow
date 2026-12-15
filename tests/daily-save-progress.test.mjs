import test from 'node:test';
import assert from 'node:assert/strict';
import { dailySaveProgress } from '../server/daily-save-progress.mjs';
import { mergeQueuedFacts } from '../server/queued-save-merge.mjs';

test('公司日报进度以已核对的报告任务为准，周报、已完成和未提交任务不受影响', () => {
  const report = {role:'report',status:'pending'};
  const company = {role:'company',status:'running'};
  const index = {role:'companyIndex',status:'pending'};
  const store = { saveJobs: () => [index,company,report] };
  const task = {status:'running',briefing:{kind:'daily'},queuedSave:{},publication:{url:'url'}};
  const progress = () => dailySaveProgress(store,task);
  assert.deepEqual(progress(),{saved:false,detail:'日报保存排队中'});
  Object.assign(report,{status:'done',result:{url:'url'}});
  assert.deepEqual(progress(),{saved:true,detail:'全量信息同步进行中'});
  company.attempt=1;
  assert.equal(progress().detail,'全量信息同步重试中');
  company.status='done';
  index.status='failed';
  task.status='failed';
  assert.equal(progress().detail,'公司索引更新失败');
  task.status='interrupted';
  assert.equal(progress().detail,'公司索引更新已中断');
  for (const patch of [{briefing:{kind:'weekly'}},{status:'ready'},{queuedSave:null}])
    assert.equal(dailySaveProgress(store,{...task,...patch}),undefined);
});

const url='https://example.com/article?a=1&b=2', other='https://example.com/more';
const fact={dimension:'产品',date:'2026-12-14',key:'发布',sources:[url,other],
  text:'发布新产品。 [官网-20261214]('+url+') [媒体-20261213]('+other+')'};
function fixture(content='',transform=x=>x) {
  const writes=[],settings=new Map();
  const documents={read:async()=>({content,revision:1}),update:async(a,u,r,xml)=>{writes.push(xml);content+=transform(xml);}};
  const store={setting:k=>settings.get(k),saveSetting:(k,v)=>settings.set(k,v)};
  return {writes,run:()=>mergeQueuedFacts({documents,store,task:{briefing:{kind:'daily'}},facts:[fact],url:'test',check(){}})};
}

test('正文、来源日期与转义后的 URL 分开校验，飞书更改链接文字不影响读回',async()=>{
  const f=fixture('',xml=>xml.replaceAll('<a href=', '<a id="ref" href=').replace('官网-20261214','原文'));
  await f.run(); await f.run();
  assert.equal(f.writes.length,1);
  assert.equal(f.writes[0].split('href=').length,3);
  assert.ok(f.writes[0].includes('a=1&amp;b=2">官网-20261214'));
  assert.ok(f.writes[0].includes('媒体-20261213'));
  assert.ok(!f.writes[0].includes(']('));
});

test('兼容旧文档中 Markdown 转换后的多个链接，缺失来源只补一次',async()=>{
  const old='<p>发布新产品。 <a href="https://example.com/article?a=1&amp;b=2">[官网-20261214]</a>（2026-12-14）</p>';
  const f=fixture(old);
  await f.run();await f.run();
  assert.equal(f.writes.length,1);
  assert.ok(!f.writes[0].includes('发布新产品'));
  assert.ok(f.writes[0].includes('补充来源'));
  assert.ok(f.writes[0].includes(other));
  assert.ok(!f.writes[0].includes('article'));
  const legacy=fixture(old.replace('（2026','<a href="'+other+'">[媒体]</a>（2026'));
  await legacy.run();
  assert.equal(legacy.writes.length,0);
});

test('其他段落有同一链接不能代替本条事实的来源验证',async()=>{
  const f=fixture('<p>其他事实 <a href="'+other+'">原文</a></p>',xml=>xml.replace(other,other+'-wrong'));
  await assert.rejects(f.run(),/未读回/);
  await assert.rejects(f.run(),/未读回/);
  assert.equal(f.writes.filter(w=>w.includes('发布新产品')).length,1);
});

test('写入回包丢失且重启后暂时读不到原文，不重复追加，读回后继续完成',async()=>{
  let content='', written='', calls=0;
  const state=new Map();
  const run=()=>mergeQueuedFacts({
    task:{briefing:{kind:'daily'}},url:'report',facts:[fact],check(){},
    store:{setting:k=>structuredClone(state.get(k)),saveSetting:(k,v)=>state.set(k,structuredClone(v))},
    documents:{read:async()=>({content,revision:1}),update:async(a,u,r,xml)=>{
      calls++; written=xml;throw new Error('response lost');
    }},
  });
  await assert.rejects(run(), /response lost/);
  await assert.rejects(run(), /暂停重复写入/);
  assert.doesNotMatch(JSON.stringify([...state]),/发布新产品|example.com/);
  content=written;
  await run();
  assert.equal(calls,1);
  assert.doesNotMatch(JSON.stringify([...state]),/pending/);
});

test('补来源后暂时无法核对时只读，明确拒绝的写入仍允许再次提交',async()=>{
  const initial='<p>发布新产品。（2026-12-14）</p>';
  const f=fixture(initial,()=> '');
  await assert.rejects(f.run(),/尚未读回/);
  await assert.rejects(f.run(),/暂停重复写入/);
  assert.equal(f.writes.length,1);
  let first=true;
  const denied=fixture('',xml=>{
    if(first){first=false;throw Object.assign(new Error('denied'),{definitelyRejected:true});}
    return xml;
  });
  await assert.rejects(denied.run(),/denied/);
  await denied.run();
  assert.equal(denied.writes.length,2);
});
