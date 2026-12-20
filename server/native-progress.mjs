import { taskModelAction } from './repair-routing.mjs';
import { RESEARCH_TIMEOUT_MS } from './product.mjs';

export function canContinue(task) {
  return task?.nativeSession && (task.status === 'failed' || task.status === 'interrupted');
}

// Cancellation of the original turn must not be undone by a late turn/end.
export function freshContinuation(task, meta, now) {
  const run = task.runs?.at(-1);
  const start = Date.parse(meta?.lastTurnStartedAt);
  return Boolean(canContinue(task) && run && run.status === task.status &&
    task.terminalId && run.terminalId === task.terminalId && meta?.agent === 'dsh-native' &&
    meta.taskId === task.id && meta.sessionId === run.sessionId &&
    (!task.nativeSessionId || meta.sessionId === task.nativeSessionId) &&
    Number(meta.turnSequence) > Number(run.failedTurnSequence ?? 0) &&
    start >= Date.parse(run.endedAt) && now >= start && now - start <= RESEARCH_TIMEOUT_MS);
}

export function isNativeRetry(task, meta, now = Date.now()) {
  return meta?.activity === 'working' && freshContinuation(task, meta, now);
}

// Keep the last durable outcome until a new delivery passes verification.
export function cardTask(store, task) {
  if (!canContinue(task) || !task.terminalId || task.queuedSave) return task;
  const meta = store.terminal?.(task.terminalId);
  if (meta && task.nativeSessionId === meta.sessionId && isNativeRetry(task, meta))
    return { ...task, status:'running', stage:'research', error:null, updatedAt:meta.lastTurnStartedAt };
  const repairAction = taskModelAction(task,meta);
  return repairAction ? {...task,repairAction} : task;
}
