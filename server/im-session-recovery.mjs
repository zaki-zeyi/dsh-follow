import { createHash } from 'node:crypto';
import { ServiceError } from './service-error.mjs';

export const overflowCode = 'CONTEXT_WINDOW_EXCEEDED';

export function contextNotice(channel, error) {
  if (error?.code !== overflowCode) return;
  const label = channel === 'wechat' ? '微信' : '飞书';
  return `当前会话上下文已满${error.summaryBalance ? '，压缩历史时模型服务提示余额不足' : ''}。请在工作台打开「已绑定${label}」，选择「新建会话」。旧记录会保留。`;
}

export function summaryBalanceError(data) {
  return typeof data?.error === 'string' && /\binsufficient_balance\b/i.test(data.error);
}

// The session log stays with DSH. Only save the reason needed by the binding
// dialog, never the underlying model response or conversation content.
export function createImSessionRecovery({ host, store, setting, ownsSession, isSessionId, pending }) {
  let balance = false;
  const off = host.on('session/event', (session, { type, data }) => {
    if (!isSessionId(session.id) || !['turn/start', 'compaction/end', 'turn/end'].includes(type)) return;
    const record = store.setting(setting);
    if (record?.id !== session.id || !ownsSession(session.id)) return;
    if (type === 'turn/start') { balance = false; return; }
    if (type === 'compaction/end') { balance = summaryBalanceError(data); return; }
    const issue = data.reason?.error?.code === overflowCode ? (balance ? 'summary_balance' : 'overflow') : undefined;
    if (!issue && data.reason?.kind !== 'completed') return;
    if (record.issue !== issue) store.saveSetting(setting, { ...record, issue });
  });

  function status() {
    const record = store.setting(setting);
    if (!record || !ownsSession(record.id)) return { state: 'empty' };
    const agent = host.agents.get(record.id);
    const busy = pending() || agent?.status === 'running' || agent?.inbox?.nextTurn?.length || agent?.inbox?.nextStep?.length;
    const revision = createHash('sha256').update(JSON.stringify([setting, record.id, record.scope, record.workspaceId])).digest('hex');
    return { state: busy ? 'busy' : 'ready', revision, issue: record.issue };
  }

  function reset(revision) {
    const current = status();
    if (!current.revision || current.revision !== revision) throw new ServiceError(409, '会话或绑定已变化，请重新打开绑定窗口。');
    if (current.state === 'busy') throw new ServiceError(409, '会话正在处理消息，请结束后再试。');
    // No await between rechecking the exact binding and removing its pointer.
    // The next verified inbound message creates a fresh session, never a replay.
    const record = store.setting(setting);
    store.deleteSetting(setting);
    if (record.pinnedByWorkbench && host.workspaceRegistry?.unpinSession) {
      void Promise.resolve().then(() => host.workspaceRegistry.unpinSession(record.id)).catch(() => {});
    }
    return { state: 'empty' };
  }
  return { status, reset, close: off };
}
