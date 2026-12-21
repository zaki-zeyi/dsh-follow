// Only explicit system/binding/storage errors may enter the pinned conversation.
// Never turn an absent report or an unrecognised area into a general repair.
const helperAreas = new Set(['feishu','wechat','storage','workbench']);
const reportAreas = new Set(['topic','company','material','briefing']);

export function repairTarget(area, reportTaskId) {
  if (reportTaskId === undefined) return helperAreas.has(area) ? 'assistant' : undefined;
  if (reportAreas.has(area) && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(reportTaskId)) return 'report';
}

export function repairableReport(task) {
  return Boolean(task && !task.remoteOnly && ['failed','interrupted'].includes(task.status));
}

// Shared by card projections, the UI and the final check before a native prompt.
// Never interpret a provider-independent HTTP 401/429 or a tool timeout as a model error.
const blocked = new Set(['QUOTA_EXCEEDED','AUTHENTICATION_ERROR','MODEL_NOT_FOUND','PERMISSION_DENIED']);
const transient = new Set(['RATE_LIMIT','AI_TIMEOUT']);

export function modelAction(category) {
  if (blocked.has(category)) return 'settings';
  if (transient.has(category)) return 'retry';
}

export function recoveryAction(task, message = task?.error) {
  if (task?.repairAction) return task.repairAction;
  if (['model_missing','model_auth','quota'].includes(task?.reportRetry?.state)) return 'settings';
  if (typeof message !== 'string') return;
  if (/没有可用模型|请选择可用模型|模型(?:不存在|不可用|未配置|鉴权失败|额度不足|余额不足)|余额不足|insufficient[ _-](?:balance|quota)|(?:API[ _-]?Key|模型密钥)(?:\s*已)?\s*(?:无效|异常|过期|失效)|\b(?:MODEL_NOT_FOUND|INVALID_API_KEY|QUOTA_EXCEEDED|AUTHENTICATION_ERROR)\b/i.test(message)) return 'settings';
  if (/模型(?:调用|服务|请求|响应)?(?:暂时|被)?(?:限流|超时)|\bAI_TIMEOUT\b/i.test(message)) return 'retry';
}

export function taskModelAction(task, meta) {
  if (!task || task.queuedSave || !['failed','interrupted'].includes(task.status)) return;
  const run = task.runs?.at(-1);
  if (task.nativeSession && task.nativeSessionId && meta?.agent === 'dsh-native' &&
      meta.id === task.terminalId && meta.taskId === task.id && meta.sessionId === task.nativeSessionId &&
      meta.lastTurnReason === 'error' && (run?.failedTurnSequence == null || run.failedTurnSequence === meta.turnSequence) &&
      !(Date.parse(run?.startedAt) > Date.parse(meta.lastTurnCompletedAt))) {
    const action = modelAction(meta.modelCategory);
    if (action) return action;
  }
  return recoveryAction(task);
}

export function taskArea(task) {
  if (task?.topic || task?.topicDigest) return 'topic';
  if (task?.briefing) return 'briefing';
  if (task?.internal) return 'material';
  if (task?.industry || task?.analysis) return 'company';
}
