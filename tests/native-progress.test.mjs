import {test} from 'node:test';
import assert from 'node:assert/strict';
import {cardTask} from '../server/native-progress.mjs';
import {activeCompanyCards} from '../server/industry.mjs';
import {topicCards} from '../server/topics.mjs';
import {TopicDigest} from '../server/topic-digest.mjs';
import {materialCards} from '../server/material-history.mjs';

for (const status of ['interrupted','failed']) {
  test(status+' 原会话继续期间，公司档案、主题总报及日报、汇总和其他资料同步进度，不改原记录', () => {
    const root = {rootName:'目录',folderToken:'Root'}, app = {mode:'default'};
    const startedAt = new Date().toISOString();
    const task = {id:'task',terminalId:'terminal',nativeSession:true,nativeSessionId:'session',
      status,stage:'research',createdAt:startedAt,feishuRoot:root,feishuApp:app,publication:{status:'pending'},
      runs:[{status,terminalId:'terminal',sessionId:'session',failedTurnSequence:1,endedAt:startedAt}]};
    const meta = {id:'terminal',taskId:'task',sessionId:'session',activity:'working',agent:'dsh-native',
      turnSequence:2,lastTurnStartedAt:startedAt};
    const store = {get:()=>task,terminal:()=>meta,setting:()=>null};
    const service = {store,feishuSettings:()=>root,binding:{applicationSnapshot:()=>app}};
    const company = cardTask(store,{...task,industry:{companies:['甲公司']}});
    assert.equal(activeCompanyCards([company],root,app)[0].status,'running');
    store.list = () => [{...task,internal:{sourceType:'local'}}];
    assert.equal(materialCards(store,root,app,[])[0].status,'running');
    const topic = {topicId:'topic',question:'主题',workflowVersion:468};
    for (const window of [undefined,{reportDate:'2026-12-16'}]) {
      store.list = () => [{...task,topic:{...topic,window}}];
      const [group] = topicCards(service,[]);
      assert.equal((window ? group.dailyReports[0] : group.totalReport).status,'running');
    }
    const digest = {store,date:()=>'today',days:()=>({today:{taskId:'task'}}),starting:new Set(),
      roster:()=>[],readyTasks:()=>true};
    assert.equal(TopicDigest.prototype.manualStatus.call(digest,'scope').status,'running');
    assert.equal(task.status,status);
    meta.turnSequence = 1;
    assert.equal(cardTask(store,task).status,status);
    meta.turnSequence = 3;
    meta.sessionId = 'other';
    assert.equal(cardTask(store,task).status,status);
  });
}
