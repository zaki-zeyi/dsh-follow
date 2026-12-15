import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { waitCloudDelivery, RESEARCH_TIMEOUT_MS } from '../server/cloud-research.mjs';
import { NativeResearcher, NativeSessions } from '../server/native-sessions.mjs';
import { CodexResearcher } from '../server/providers/codex.mjs';
import { CodexTerminalResearcher } from '../server/providers/codex-terminal.mjs';
import { HarnessResearcher } from '../server/providers/harness.mjs';
import { startRuntime } from '../server/runtime.mjs';
import { fixture } from './helpers.mjs';
import { mockHost } from './fixtures/fake-native-host.mjs';
function deliveryFixture(){const dir=mkdtempSync(resolve(tmpdir(),'research-deadline-'));const meta={id:randomUUID(),deliveryRequestId:randomUUID(),deliveryPath:resolve(dir,'receipt.json')};return{meta,dir,close(){rmSync(dir,{recursive:true,force:true});}};}
test('调研执行器默认都使用 60 分钟，不覆盖显式的独立运行配置', async () => {
  const expected = 60 * 60_000;
  assert.equal(RESEARCH_TIMEOUT_MS, expected);
  assert.deepEqual([
    new NativeResearcher({}).timeoutMs,
    new CodexTerminalResearcher({}).timeoutMs,
    new CodexResearcher().timeoutMs,
    new HarnessResearcher().timeoutMs,
  ], Array(4).fill(expected));
  for (const [mode, envKey] of [['codex', 'CODEX_TIMEOUT_MS'], ['live', 'HARNESS_TIMEOUT_MS'], ['native', null]]) {
    for (const override of envKey ? [undefined, 45_000] : [undefined]) {
      const f = deliveryFixture();
      let runtime;
      try {
        runtime = await startRuntime({ port: 0, dataDir: f.dir, host: mode === 'native' ? mockHost() : undefined,
          binding: { close() {} }, workbenchModelsSupported: false,
          env: { RESEARCH_MODE: mode, ...(override !== undefined ? { [envKey]: String(override) } : {}) } });
        assert.equal(runtime.service.researcher.timeoutMs, override ?? expected);
        if (mode === 'native') assert.equal(runtime.service.researcher.legacy.timeoutMs, expected);
      } finally { await runtime?.close(); f.close(); }
    }
  }
});

test('PRD 9209：第 45 分钟交付成功，不再使用旧的 30 分钟时限', async () => {
  const f = deliveryFixture();
  let elapsed = 0;
  const sessions = {
    get: () => ({ activity: elapsed === 45 * 60_000 ? 'waiting_input' : 'working' }),
    cancel: () => assert.fail('45 分钟内不应取消'),
  };
  try {
    const result = await waitCloudDelivery(sessions, f.meta, {
      signal: new AbortController().signal, now: () => elapsed,
      pause: async () => {
        elapsed += 15 * 60_000;
        if (elapsed === 45 * 60_000) writeFileSync(f.meta.deliveryPath, JSON.stringify({
          requestId: f.meta.deliveryRequestId, status: 'published', folderToken: 'folder', url: 'https://example.feishu.cn/docx/Done',
        }));
      },
    });
    assert.equal(result.cloudDelivery.status, 'published');
  } finally { f.close(); }
});

test('60 分钟整可接收入队回执，不等待后台保存完成', async () => {
  const meta = { id: 'session', taskId: 'task', queuedSavePath: 'configured', deliveryRequestId: 'delivery' };
  let elapsed = 0;
  const sessions = {
    store: { get: () => elapsed === 60 * 60_000 ? { queuedSave: { requestId: 'delivery' } } : undefined },
    get: () => ({ activity: 'working' }),
    cancel: () => assert.fail('时限内入队不应取消'),
  };
  assert.deepEqual(await waitCloudDelivery(sessions, meta, {
    signal: new AbortController().signal, now: () => elapsed, pause: async () => { elapsed = 60 * 60_000; },
  }), { queuedSave: true });
});

for (const queued of [true, false]) {
  test(`60 分钟整仍等待，超过才取消当前轮次（${queued ? '提交增量' : '直接交付'}）`, async () => {
    const meta = { id: 'session', deliveryRequestId: 'delivery', ...(queued ? { queuedSavePath: 'configured' } : {}) };
    let elapsed = 0, cancelled = 0, checkedBoundary = false;
    const sessions = { store: { get: () => undefined }, get: () => ({ activity: 'working' }), cancel: () => { cancelled++; } };
    await assert.rejects(waitCloudDelivery(sessions, meta, {
      signal: new AbortController().signal, now: () => elapsed,
      pause: async () => {
        if (elapsed === 0) elapsed = 60 * 60_000;
        else { checkedBoundary = true; assert.equal(cancelled, 0); elapsed++; }
      },
    }), queued ? /超过 60 分钟仍未提交增量/ : /超过 60 分钟仍未完成飞书交付/);
    assert.equal(checkedBoundary, true);
    assert.equal(cancelled, 1);
  });
}
test('重发指令先清除上一轮完成时间，不把继续会话误判成已结束',async()=>{
 const f=fixture(),host=mockHost(),sessions=new NativeSessions(f.store,host,{workRoot:resolve(f.dir,'sessions')});
 try{const task={id:randomUUID()},meta=await sessions.create(task);meta.lastTurnCompletedAt='2026-11-02T00:00:00Z';meta.lastTurnReason='completed';f.store.saveTerminal(meta);host.sessionController.prompt=async()=>({accepted:true});await sessions.send(meta.id,'继续处理已有资料');assert.equal(sessions.get(meta.id).lastTurnCompletedAt,null);assert.equal(sessions.get(meta.id).activity,'working');}finally{sessions.close();await f.close();}
});

test('回执二次检查避免重复补交，未收到时最多补交两次', async () => {
  for (const late of [true,false]) {
    const meta = { id:'terminal', taskId:'task', sessionId:'session', deliveryRequestId:'request', queuedSavePath:'client' };
    const task = {status:'running',terminalId:'terminal'};
    let sends = 0, time = 0;
    const sessions = {
      get:()=>({...meta,turnSequence:sends+1,activity:'waiting_input',lastTurnCompletedAt:'done',lastTurnReason:'completed'}),
      store:{get:()=>task},send:async()=>{sends++;},
    };
    const work = waitCloudDelivery(sessions,meta,{signal:new AbortController().signal,
      now:()=>time,pause:async n=>{time+=n;if(late) task.queuedSave={requestId:'request'};},beforeSupplement:async()=>{}});
    if (late) assert.deepEqual(await work,{queuedSave:true});
    else await assert.rejects(work,/未收到可保存/);
    assert.equal(sends,late?0:2);
  }
});
