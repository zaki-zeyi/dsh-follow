import test from 'node:test';
import assert from 'node:assert/strict';
import {refreshIndex} from '../server/index-refresh.mjs';
import {createScopedSync} from '../server/sync-once.mjs';

test('索引变化时共享一次重读，账号变更或连续冲突时不写入过期结果',async()=>{
  for (const mode of ['account','twice','recover','unrelated']) {
    const events=[],app={ownerOpenId:'one'},root={folderToken:'root'},index={manifestUrl:'old'};
    const sync=createScopedSync();
    const service={binding:{applicationSnapshot:()=>app},feishuSettings:()=>root,
      store:{telemetry:{indexRefresh:(...args)=>events.push(args)}}};
    let calls=0;
    const refresh=()=>refreshIndex(service,sync,'library',root,app,()=>1,()=>index,async check=>{
      calls++;
      if(mode==='account') app.ownerOpenId='two';
      check();
      if(mode==='recover' && calls===2) return index.manifestUrl;
      if(mode!=='unrelated') index.manifestUrl='next';
      throw Object.assign(Error(),{code:'LIBRARY_CHANGED'});
    });
    const result=Promise.all([refresh(),refresh()]);
    if(mode==='recover')assert.deepEqual(await result,['next','next']);
    else await assert.rejects(result,{code:'LIBRARY_CHANGED'});
    assert.equal(calls,['recover','twice'].includes(mode)?2:1);
    assert.equal(events.length,1);
    assert.equal(events[0][2],mode==='account'?'scope_changed':mode==='recover'?'recovered':'failed');
  }
});
