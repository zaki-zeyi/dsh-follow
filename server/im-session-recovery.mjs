export const overflowCode = 'CONTEXT_WINDOW_EXCEEDED';

export function contextNotice(channel, error) {
  if (error?.code !== overflowCode) return;
  const label = channel === 'wechat' ? '微信' : '飞书';
  if (error.switched) return error.executed
    ? `已切换到新的${label}会话。本轮已调用工具，请先核对结果，未自动重复执行。`
    : `已切换到新的${label}会话，本条消息仍未完成。请稍后重试或缩短消息。`;
  return `${label}会话压缩失败，暂时无法切换。请稍后重试。`;
}

export function recoveryIssue(reason, compactionError) {
  if (reason?.kind !== 'error') return;
  const code = reason.error?.code;
  if (code === overflowCode) return 'overflow';
  if (code === 'MODEL_SWITCH_COMPACTION_FAILED' || code === 'COMPACTION_FAILED' || compactionError) return 'compaction';
}

// Observe desktop turns too. Store a category only, never model responses or
// message content. A later successful turn or compaction supersedes the error.
export function watchImTurns({ host, store, setting, ownsSession, isSessionId, failed }) {
  let failedCompression = false;
  return host.on('session/event', (session, { type, data }) => {
    if (!isSessionId(session.id) || !['turn/start', 'compaction/end', 'turn/end'].includes(type)) return;
    const record = store.setting(setting);
    if (record?.id !== session.id || !ownsSession(session.id)) return;
    if (type === 'turn/start') { failedCompression = false; return; }
    if (type === 'compaction/end') { failedCompression = Boolean(data.error); return; }
    const issue = recoveryIssue(data.reason, failedCompression);
    if (!issue && data.reason?.kind !== 'completed') return;
    if (record.issue !== issue) store.saveSetting(setting, { ...record, issue });
    if (issue) failed(session.id);
  });
}

// This is a single handoff of the verified input, not a retry loop. The host
// inbox claim, command bindings and abort checks are renewed by send().
export async function answerWithRecovery(send, switchSession, current, hasAction) {
  try { return await send(); }
  catch (error) {
    if (error?.code !== overflowCode || !current()) throw error;
    try { await switchSession(); }
    catch { throw error; }
    if (!current()) throw error;
    if (hasAction() || error.executed) throw Object.assign(error, { switched: true, executed: true });
    try { return await send(); }
    catch (retryError) {
      if (retryError?.code === overflowCode) retryError.switched = true;
      throw retryError;
    }
  }
}
