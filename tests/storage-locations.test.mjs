import test from 'node:test';
import assert from 'node:assert/strict';
import { ResearchService } from '../server/service.mjs';
import { Store } from '../server/store.mjs';
import { changeLocation } from '../server/storage-locations.mjs';
import { documentScope } from '../server/document-deletion-state.mjs';
import { library, libraryKey } from '../server/industry.mjs';
import { topicCards, topicFolderKey, topicDocumentKey } from '../server/topics.mjs';
import { cloudPublications } from '../server/cloud-publications.mjs';
import { QueuedSaves } from '../server/queued-saves.mjs';
import { FeishuDirectories } from '../server/feishu-directories.mjs';

const folder = token => 'https://example.feishu.cn/drive/folder/' + token;
const doc = name => ({ name, type:'docx', url:'https://example.feishu.cn/docx/' + name });
const app = { mode:'default' };
const topicId = '78940000-0000-4000-8000-000000000001';
function fixture(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const service = new ResearchService(store, {}, {});
  service.binding = { applicationSnapshot: () => app, requireBound: async () => ({}) };
  service.cloudOnly = true;
  const root = service.setFeishuSettings({ folderUrl: folder('Root') });
  const files = { Root:[{type:'folder',name:'全量信息',token:'Old'}], Old:[doc('OldCompany')], New:[doc('NewCompany')], Custom:[doc('NewTotal'), {type:'folder', name:'日报',token:'Daily'}], Daily:[doc('NewDaily')] };
  const run = async (_, args) => {
    assert.ok(args.includes('list'));
    const token = args[args.indexOf('--folder-token') + 1];
    if (token === 'Denied') throw new Error('access denied');
    return { stdout: JSON.stringify({ok:true,data:{files:files[token] ?? [],has_more:false}}) };
  };
  const change = (folderUrl, id) => changeLocation(service, { scope:documentScope(root,app), topicId:id, folderUrl },
    { libraryRun:run, publicationRun:run });
  return {store,service,root,change,run,files};
}

test('custom company library uses its own index and queue, failed switches leave the selection intact',async t=>{
  const {store,service,root,change,run} = fixture(t);
  store.saveSetting(libraryKey(root,app), {folderToken:'Old',companies:[doc('OldCompany')]});
  await change(folder('New')+'?share=secret');
  const current=service.feishuSettings();
  assert.equal(current.locations.library.url,folder('New'));
  assert.equal(library(store,current,app).companies[0].name,'NewCompany');
  const task={feishuRoot:current,feishuApp:app,industry:{companies:['NewCompany']},publication:{}};
  await new FeishuDirectories(store,{run}).resolve(task);
  const jobs=new QueuedSaves(service,{}).plan(task,{facts:[{company:'NewCompany'}]});
  assert.deepEqual(jobs.map(j=>j.parent),['New','New']);
  assert.equal(jobs[0].url,doc('NewCompany').url);
  await assert.rejects(change(folder('Denied')));
  await assert.rejects(change('https://invalid.example/drive/folder/Test'));
  assert.equal(service.feishuSettings().locations.library.token,'New');
  assert.equal(library(store,root,app).companies[0].name,'OldCompany');
  await change(null);
  assert.equal(service.feishuSettings().locations,undefined);
});

test('topic switch isolates original total, scheduled daily jobs and restoring the original folder',async t=>{
  const {store,service,root,change,run,files}=fixture(t);
  const old={id:'old',topic:{topicId,question:'算力',workflowVersion:468},feishuApp:app,feishuRoot:root,
    createdAt:new Date().toISOString(),publication:{url:doc('Original').url,status:'published'},status:'ready'};
  store.save(old);
  store.saveSetting(topicFolderKey(old),{folderToken:'OldFolder',rootName:'主题追踪'});
  store.saveSetting(topicDocumentKey(old),{url:old.publication.url});
  await change(folder('Custom'),topicId);
  const remote=await cloudPublications(service,'topic');
  const cards=topicCards(service,remote.items);
  assert.equal(cards.length,1);
  assert.equal(cards[0].totalReport.publication.url,doc('NewTotal').url);
  assert.equal(cards[0].dailyReports.length,1);
  const daily={...old,id:'daily',feishuRoot:service.feishuSettings(),publication:{},
    topic:{...old.topic,totalMergeRequired:true,window:{reportDate:'2026-12-14'}}};
  await new FeishuDirectories(store,{run}).resolve(daily);
  const jobs=new QueuedSaves(service,{}).plan(daily,{facts:[]});
  assert.deepEqual(jobs.map(j=>[j.role,j.parent,j.url]),[['report','Daily',undefined]]);
  assert.equal(store.setting(topicDocumentKey(daily)).url,doc('NewTotal').url);
  assert.equal(store.setting(topicDocumentKey(old)).url,old.publication.url);
  files.Ambiguous=[doc('One'),doc('Two')];
  await assert.rejects(change(folder('Ambiguous'),topicId),/多份总报/);
  await change(null,topicId);
  assert.equal(topicCards(service,[])[0].totalReport.publication.url,old.publication.url);
});

test('busy workbench, obsolete scope and old native saves cannot redirect writes',async t=>{
  const {service,root,change}=fixture(t);
  service.queue.push({id:'busy'});
  await assert.rejects(change(folder('Custom')),/正在执行/);
  service.queue.pop();
  await assert.rejects(changeLocation(service,{scope:'stale',folderUrl:folder('Custom')}),/已变化/);
  await change(folder('New'));
  assert.throws(()=>service.assertStorageLocation({industry:{},feishuRoot:root}),/原目录/);
  assert.doesNotThrow(()=>service.assertStorageLocation({topic:{topicId},feishuRoot:root}));
});

for (const category of ['daily','weekly','analysis','internal','topics']) {
  test(category + ' validates before switching, isolates and restores placement', async t => {
    const {service,root,run} = fixture(t);
    const change = folderUrl => changeLocation(service, {scope:documentScope(root,app),category,folderUrl},{publicationRun:run});
    await change(folder('New'));
    assert.equal(service.feishuSettings().locations[category].token,'New');
    await assert.rejects(change(folder('Denied')));
    assert.equal(service.feishuSettings().locations[category].token,'New');
    await change(null);
    assert.equal(service.feishuSettings().locations?.[category],undefined);
  });
}

test('theme root switch reads the selected tree and retains explicit topic overrides',async t=>{
  const {service,root,run,files,store,change}=fixture(t);
  files.Themes=[{type:'folder',name:'算力',token:'Custom'}];
  const select = folderUrl => changeLocation(service,{scope:documentScope(root,app),category:'topics',folderUrl},{publicationRun:run});
  await select(folder('Themes'));
  const [item]=(await cloudPublications(service,'topic')).items;
  assert.equal(item.topicFolderToken,'Custom');
  const task={topic:item.topic,feishuApp:app,feishuRoot:service.feishuSettings()};
  await new FeishuDirectories(store,{run}).resolve(task);
  assert.equal(task.topicLibrary.folderToken,'Custom');
  await change(folder('New'),item.topic.topicId);
  await select(null);
  const remote=await cloudPublications(service,'topic');
  assert.equal(remote.items[0].topicFolderToken,'New');
});

test('weekly history and writes use the selected folder independently of daily', async t => {
  const {service,root,run,store} = fixture(t);
  for (const [category, token] of [['daily','Daily'],['weekly','New']]) {
    await changeLocation(service,{scope:documentScope(root,app),category,folderUrl:folder(token)},{publicationRun:run});
  }
  const current=service.feishuSettings();
  store.saveSetting(libraryKey(current,app),{folderToken:'Old',manifestUrl:doc('Index').url,companies:[]});
  for (const [kind,token,title] of [['weekly','New','NewCompany'],['daily','Daily','NewDaily']]) {
    const history=await cloudPublications(service,kind);
    assert.equal(history.items[0].publication.url,doc(title).url);
    const task={feishuApp:app,feishuRoot:current,briefing:{kind}};
    await new FeishuDirectories(store,{run}).resolve(task);
    assert.equal(task.briefingLibrary.folderToken,token);
  }
});
