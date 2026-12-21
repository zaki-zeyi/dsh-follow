export const overflowCode = 'CONTEXT_WINDOW_EXCEEDED';

export function contextNotice(channel, error) {
  if (error?.code !== overflowCode) return;
  const label = channel === 'wechat' ? '微信' : '飞书';
  const message = `${label}会话压缩失败，已保留原会话。`;
  return message + (error.executed
    ? '本轮已调用工具，请先核对结果。'
    : '请检查工作台选中的模型后再试。');
}

export function isContextFailure(reason, compactionError) {
  if (reason?.kind !== 'error') return false;
  const code = reason.error?.code;
  return code === overflowCode || code === 'MODEL_SWITCH_COMPACTION_FAILED' ||
    code === 'COMPACTION_FAILED' || compactionError;
}
