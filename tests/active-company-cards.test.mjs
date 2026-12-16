import test from 'node:test';
import assert from 'node:assert/strict';
import { activeCompanyCards, retryableCompanyCards } from '../server/industry.mjs';

test('跨页在研公司按账号、目录隔离，批量任务按公司去重并优先展示执行中的任务', () => {
  const feishuRoot = { folderToken: 'root' }, feishuApp = { profile: 'p', appId: 'app', ownerOpenId: 'owner' };
  const task = { id: 'current', feishuRoot, feishuApp, status: 'running', stage: 'research',
    industry: { companies: ['甲', '乙'], dimensions: ['团队'], requirements: 'private' } };
  const tasks = [
    { ...task, id: 'next', status: 'queued', industry: { companies: ['甲','丙'] } },
    ...Array(101).fill({ ...task, status: 'ready' }),
    task, { ...task, id: 'older' },
  ];
  const rows = activeCompanyCards(tasks, feishuRoot, feishuApp);
  assert.deepEqual(rows.map(r => [r.name,r.taskId]).sort(), [['甲','current'],['乙','current'],['丙','next']].sort());
  assert.doesNotMatch(JSON.stringify(rows), /private/);
  assert.deepEqual(activeCompanyCards(tasks, feishuRoot, { ...feishuApp, ownerOpenId: 'other' }), []);
  assert.deepEqual(activeCompanyCards(tasks, { ...feishuRoot, locations: { library: {token:'other'} } }, feishuApp), []);
  assert.deepEqual(activeCompanyCards([{ ...task, status:'failed' }, { ...task, status:'interrupted' }], feishuRoot, feishuApp), []);
});

test('失败公司保留原任务可手动整批重试，不显示已有后续任务或其他账号的失败', () => {
  const root = {folderToken:'root'}, app = {ownerOpenId:'me'};
  const task = {id:'batch',feishuRoot:root,feishuApp:app,status:'failed',
    industry:{companies:['甲','乙','丙'],dimensions:['融资']}};
  const tasks = [{...task,id:'recent',status:'ready',industry:{companies:['甲']}},
    {...task,id:'busy',status:'running',industry:{companies:['乙']}},task,{...task,id:'old'}];
  assert.deepEqual(retryableCompanyCards(tasks,root,app).map(t=>[t.name,t.taskId,t.batchSize]),[['丙','batch',3]]);
  assert.deepEqual(retryableCompanyCards(tasks,root,{ownerOpenId:'other'}),[]);
  assert.deepEqual(retryableCompanyCards([{...task,publication:{status:'published'}}],root,app),[]);
});
