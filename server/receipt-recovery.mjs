import { readFileSync } from 'node:fs';
import { parseAgentDelivery } from './agent-delivery.mjs';
import { modelIssue } from './native-model-failure.mjs';

const aliases = {
  request_id:'requestId', folder_token:'folderToken', report_folder_token:'reportFolderToken',
  document_url:'url', topic_root_folder_token:'topicRootFolderToken', topic_folder_token:'topicFolderToken',
  library_folder_token:'libraryFolderToken', analysis_folder_token:'analysisFolderToken',
};

function inspect(meta, task, readback) {
  let text;
  try { text = readFileSync(meta.deliveryPath,'utf8').trim(); }
  catch (e) { return {error:e.code === 'ENOENT' ? 'missing' : 'read_failed'}; }
  if (!text || text.length > 524288) return {error:'invalid_json'};
  const fenced = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  let value, repaired = !!fenced;
  try { value = JSON.parse(fenced?.[1] ?? text); }
  catch { return {error:'invalid_json'}; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {error:'invalid_format'};
  for (const [alias,key] of Object.entries(aliases)) {
    if (!Object.hasOwn(value,alias)) continue;
    if (Object.hasOwn(value,key) && value[key] !== value[alias])
      return {error:key === 'requestId' ? 'request_mismatch' : 'field_conflict', stop:true};
    value[key] = value[alias];
    repaired = true;
  }
  for (const key of ['partial','noUpdates','gapReason','sourceTitle']) {
    if (value[key] === null) {
      delete value[key];
      repaired = true;
    }
  }
  if (value.requestId && value.requestId !== meta.deliveryRequestId)
    return {error:'request_mismatch',stop:true};
  if (value.folderToken && meta.targetFolderToken && value.folderToken !== meta.targetFolderToken)
    return {error:'folder_mismatch',stop:true};
  if (value.status === 'failed' || value.status === 'awaiting_authorization')
    return {error:'agent_failed',stop:true,message:value.requestId && typeof value.error === 'string' && value.error.slice(0,500)};
  if (!value.requestId || !value.folderToken || !value.url) return {error:'missing_field'};
  // Only a missing status can be inferred, and only behind mandatory remote verification.
  const candidate = !Object.hasOwn(value,'status') && !value.error;
  if (candidate && readback) value.status = 'published';
  if (!value.status) return {error:'missing_field'};
  try {
    const receipt = parseAgentDelivery(JSON.stringify(value), task);
    if (receipt.status !== 'published') return {error:'incomplete'};
    if ((receipt.report && !receipt.analysisFolderToken) || (task.topicDigest && !receipt.reportFolderToken) ||
        (task.industry && (!receipt.libraryFolderToken || !receipt.companies?.some(c=>c.url===receipt.url))))
      return {error:'missing_field'};
    return {receipt, repaired, candidate};
  } catch { return {error:'invalid_format'}; }
}

export async function waitHandoff(sessions, meta, {signal, timeoutMs, now, pause, beforeSupplement}) {
  const deadline = now() + timeoutMs;
  const trace = {count:0, wait:0, method:'none'};
  let originalResearch;
  function current(turn) {
    signal.throwIfAborted();
    const task = sessions.store.get(meta.taskId), state = sessions.get(meta.id);
    if (state.lastTurnCompletedAt && ['cancelled','canceled','aborted'].includes(state.lastTurnReason))
      throw Object.assign(new Error('用户已取消本次调研'), {code:'USER_CANCELLED'});
    if (task?.status !== 'running' || task.terminalId !== meta.id || task.nativeSessionId !== meta.sessionId ||
        state.sessionId !== meta.sessionId || state.deliveryRequestId !== meta.deliveryRequestId ||
        (turn != null && (state.turnSequence !== turn || state.activity !== 'waiting_input' || state.lastTurnReason !== 'completed')))
      throw new Error('原会话状态已变化，停止自动补交');
    return {task,state};
  }
  try {
    while (now() < deadline) {
      const {task,state} = current();
      if (!state.lastTurnCompletedAt) {
        await pause(150,null,{signal});
        continue;
      }
      if (state.lastTurnReason !== 'completed' || state.activity !== 'waiting_input') {
        const issue = modelIssue(sessions.store,task,state);
        throw Object.assign(new Error(issue?.message ?? '原生会话执行失败，请查看会话详情'), {code:state.lastTurnErrorCode});
      }
      const start = now();
      let guarded = false;
      while (now() < deadline) {
        current(state.turnSequence);
        const elapsed = now() - start;
        const result = inspect(meta,task,trace.count === 2 && elapsed >= 5000);
        if (result.receipt) {
          trace.method = result.candidate ? 'feishu_readback' : trace.count ? 'ai_resubmit' :
            result.repaired ? 'format_repair' : trace.error ? 'delayed_read' : 'none';
          if (result.repaired) trace.error ??= 'invalid_format';
          return {cloudDelivery:result.receipt, requireReadback:result.candidate};
        }
        trace.error ??= result.error;
        trace.last = result.error;
        if (result.stop) throw new Error(result.message || '回执与本次任务不符或交付已停止，请在原会话核对');
        if (elapsed < 5000) {
          const ms = Math.max(0,Math.min(500,5000-elapsed,deadline-now()));
          await pause(ms,null,{signal});
          trace.wait += ms;
        } else if (trace.count >= 2 || !beforeSupplement) {
          throw new Error('本轮未交付有效的完成回执，请在原会话核对结果');
        } else if (!guarded) {
          await beforeSupplement();
          guarded = true; // Read again after the asynchronous account check.
        } else {
          originalResearch ??= state.researchTrace;
          trace.count++;
          await sessions.send(meta.id, '第'+trace.count+'次补交。只使用本会话已有调研结果，仅按原格式补写本次 JSON 回执到 '+
            JSON.stringify(meta.deliveryPath)+'，requestId 固定为 '+meta.deliveryRequestId+
            '。禁止重新检索、调研、创建或修改飞书文档、发送通知。已生成报告则填写真实目录和链接，未生成或不能确认则返回 failed 和 error，不猜测。');
          break;
        }
      }
    }
    const {state} = current();
    if (state.activity === 'working') sessions.cancel(meta.id);
    throw new Error('调研超时仍未完成飞书交付，请在原会话核对后重试');
  } finally {
    const latest = sessions.get(meta.id);
    if (latest?.deliveryRequestId === meta.deliveryRequestId && latest.sessionId === meta.sessionId) {
      latest.receiptTrace = trace;
      if (originalResearch) latest.researchTrace = originalResearch;
      sessions.store.saveTerminal(latest);
    }
  }
}
