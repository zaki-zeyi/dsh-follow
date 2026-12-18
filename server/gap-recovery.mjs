import { readFileSync } from 'node:fs';
import { parseAgentDelivery } from './agent-delivery.mjs';

// Recheck only the original completed turn rejected by one of the two legacy
// validations. A matching company name or a link on the card is not proof.
export function legacyGapReceipt(task, meta) {
  if (task.status !== 'failed' || !task.cloudOnly || !task.nativeSession || task.queuedSave ||
      task.publication?.status === 'published' || !meta?.agentHandoff || !meta.deliveryPath ||
      meta.activity !== 'waiting_input' || meta.lastTurnReason !== 'completed' || !meta.lastTurnCompletedAt ||
      meta.taskId !== task.id || task.terminalId !== meta.id || task.nativeSessionId !== meta.sessionId) return;
  const run = task.runs?.at(-1);
  if (run?.status !== 'failed' || run.terminalId !== meta.id || run.sessionId !== meta.sessionId ||
      !meta.turnSequence || run.failedTurnSequence !== meta.turnSequence || meta.turnInitialDeliveryKey) return;
  const rejectedNotes = task.analysis && task.error === '资料不足公司必须属于本次选择范围';
  const rejectedCoverage = (task.industry || task.analysis) && task.error === '本轮未交付有效的完成回执，请在原会话核对结果';
  if (!rejectedNotes && !rejectedCoverage) return;
  try {
    const text = readFileSync(meta.deliveryPath, 'utf8');
    if (text.length > 524288) return;
    if (rejectedCoverage && !['partial', 'noUpdates'].includes(JSON.parse(text.replace(/^\uFEFF/, '')).status)) return;
    const receipt = parseAgentDelivery(text, task);
    if (receipt.status !== 'published' || receipt.requestId !== meta.deliveryRequestId) return;
    if (rejectedNotes && task.previousDelivery?.待核对文档 !== receipt.url) return;
    if (task.analysis && (!receipt.analysisManifestUrl || receipt.report?.url !== receipt.url)) return;
    return receipt;
  } catch { /* Missing or invalid receipts stay failed. */ }
}
