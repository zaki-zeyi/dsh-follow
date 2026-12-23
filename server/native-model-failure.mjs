// Keep only fixed categories. Provider messages can contain prompt text or secrets.
export function turnErrorCode(reason) {
  const { code, message } = reason?.error ?? {};
  if (code === 'PI_AI_ERROR' && typeof message === 'string' &&
      /^\s*Provider finish_reason:\s*content_filter\s*$/i.test(message)) return 'CONTENT_FILTER';
  return /^[A-Z0-9_]{1,64}$/.test(code ?? '') ? code : undefined;
}

const reasons = new Map([
  ['INVALID_REQUEST', '模型服务拒绝了请求参数（INVALID_REQUEST）。'],
  ['CONTENT_FILTER', '模型服务因内容过滤中止了本轮（content_filter）。请检查调研范围和资料来源。'],
  // Older hosts retained this umbrella code without the provider finish reason.
  ['PI_AI_ERROR', '模型调用失败（PI_AI_ERROR），请在原生会话中查看详情。'],
]);

// Only a failed model turn on this task can block automatic research.
// Tool failures, previous sessions and saves already accepted by the queue are independent.
const pauses = new Map([
  ['QUOTA_EXCEEDED','quota'], ['AUTHENTICATION_ERROR','model_auth'], ['MODEL_NOT_FOUND','model_missing'],
]);

function failedTurn(task, meta) {
  if (!task?.nativeSession || !task.cloudOnly || task.queuedSave || !meta ||
      meta.agent !== 'dsh-native' || meta.taskId !== task.id || meta.id !== task.terminalId ||
      !task.nativeSessionId || meta.sessionId !== task.nativeSessionId ||
      meta.lastTurnReason !== 'error') return;
  return meta.modelCategory;
}

export function modelPause(task, meta) {
  const category=failedModelCategory(task,meta);
  return pauses.get(category);
}

export function failedModelCategory(task,meta) {
  const category=failedTurn(task,meta);
  if (!category) return;
  const run = task.runs?.at(-1);
  if (run?.failedTurnSequence != null && run.failedTurnSequence !== meta.turnSequence) return;
  if (!(Date.parse(run?.startedAt) > Date.parse(meta.lastTurnCompletedAt))) return category;
}

export const quotaMessage = '模型额度不足，已暂停此任务的自动调研。请补充额度后点击「重试」，或切换模型恢复符合条件的当日任务。';

export function pauseMessage(state) {
  if (state === 'model_auth') return '模型鉴权失败，已暂停自动调研。请检查 DSH 模型的 API Key 或重新登录，再点击「重试」。';
  if (state === 'model_missing') return '当前模型不存在，已暂停自动调研。请切换到可用模型。若未自动恢复，请核对任务后点击「重试」。';
  return quotaMessage;
}

export function modelIssue(store, task, meta) {
  if (!task?.nativeSession || !task.cloudOnly || (!meta?.queuedSavePath && !meta?.agentHandoff) ||
      meta.agent !== 'dsh-native' || meta.taskId !== task.id || meta.id !== task.terminalId ||
      meta.sessionId !== task.nativeSessionId || meta.activity !== 'waiting_input' ||
      meta.lastTurnReason !== 'error' || task.queuedSave) return;
  const pauseReason = pauses.get(failedTurn(task,meta));
  const reason = pauseReason ? pauseMessage(pauseReason) : reasons.get(meta.lastTurnErrorCode);
  if (!reason) return;
  // A draft creation can be outstanding even without a queue acknowledgement.
  const fresh = task.publication?.status === 'pending' && !task.publication.url &&
    !meta.delivery && !store.setting('save-stage:' + meta.deliveryRequestId);
  if (pauseReason) return { fresh, message: fresh ? reason : reason + '已有保存记录，请先核对原会话和飞书文档。' };
  return { fresh, message: reason + (fresh
    ? '在工作台点击「重试」将新建会话，保留原任务和历史记录。'
    : '已有保存记录，请先核对原会话和飞书文档。') };
}
