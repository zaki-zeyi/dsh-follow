import { workspacePath } from './native-workspace-path.mjs';
import { randomUUID } from 'node:crypto';
import { isContextFailure, overflowCode } from './im-session-recovery.mjs';
import { registerNativeImPreset } from './native-im-preset.mjs';

export async function createNativeImChat(host, { nativeSessions, store, setting, activeScope, definition }) {
  const { id: presetId, title, label, isSessionId, makeSessionId } = definition;
  // A saved channel session can resume directly from the desktop before the
  // first incoming message. Recheck ownership after every account change.
  const ownsSession = id => {
    if (!isSessionId(id)) return false;
    const record = store.setting(setting), workspace = nativeSessions.workspaceState();
    return record?.id === id && Boolean(record.scope) && record.scope === activeScope()
      && workspace?.id === record.workspaceId && workspace.sessionIds.includes(id);
  };
  const preset = await registerNativeImPreset(host, definition, ownsSession);
  const lifecycle = new AbortController();
  let queue = Promise.resolve();
  const serial = work => {
    const result = queue.then(work);
    queue = result.catch(() => {});
    return result;
  };

  function validateHeader(header, id, workspace) {
    const cwd = workspacePath(host.workspaceRegistry, workspace);
    if (header?.id !== id || header.cwd !== cwd || header.origin || header.parentSession || header.isSeeded
      || header.agentPreset !== presetId) throw new Error(`Invalid ${label} workspace session`);
  }

  async function pinCurrent() {
    const record = store.setting(setting), workspace = nativeSessions.workspaceState();
    const registry = host.workspaceRegistry;
    if (!record || !workspace || record.pinnedByWorkbench || !isSessionId(record.id)
      || record.scope !== activeScope() || record.workspaceId !== workspace.id
      || !workspace.sessionIds.includes(record.id) || typeof registry?.pinSession !== 'function') return;
    try {
      const saved = await host.sessionPersistence.stat(record.id);
      validateHeader(saved?.header ?? host.agents.get(record.id)?.session.header, record.id, workspace);
      if (store.setting(setting)?.id !== record.id || record.scope !== activeScope()) return;
      await registry.pinSession(record.id);
      const current = store.setting(setting);
      if (current?.id === record.id && current.scope === record.scope) {
        store.saveSetting(setting, { ...current, pinnedByWorkbench: true });
      }
    } catch {
      // Archived sessions and hosts with a transient pin failure can still chat.
    }
  }

  async function open(scope, isCurrent, signal) {
    const assertCurrent = () => {
      signal.throwIfAborted();
      if (!scope || !isCurrent()) throw new Error(`${label} session binding changed`);
    };
    assertCurrent();
    const workspace = await nativeSessions.workspace();
    assertCurrent();
    const record = store.setting(setting);
    let id = record?.scope === scope && record.workspaceId === workspace.id ? record.id : undefined;
    if (id !== undefined) {
      if (!isSessionId(id)) throw new Error(`Invalid ${label} session binding`);
      const stored = await host.sessionPersistence.stat(id, { signal });
      assertCurrent();
      const live = host.agents.get(id);
      if (!stored && !live && !workspace.sessionIds.includes(id)) id = undefined;
      else validateHeader(stored?.header ?? live?.session.header, id, workspace);
    }
    if (!id) {
      const requested = makeSessionId();
      const created = await host.sessionController.create({ workspaceId: workspace.id, sessionId: requested, agentPreset: presetId });
      assertCurrent();
      if (created.sessionId !== requested || created.agentPreset !== presetId) throw new Error(`Unexpected ${label} session`);
      await host.sessionController.rename({ sessionId: requested, title });
      assertCurrent();
      id = requested;
    }
    if (!workspace.sessionIds.includes(id)) await workspace.attachSession(id);
    assertCurrent();
    const { agent } = await host.sessionController.resolveAgent(id);
    assertCurrent();
    validateHeader(agent?.session.header, id, workspace);
    if (id !== record?.id) {
      await preset.assertCandidate(agent, id);
      assertCurrent();
      store.saveSetting(setting, { scope, id, workspaceId: workspace.id });
    }
    await pinCurrent();
    await preset.assertAgent(agent, id);
    if (!ownsSession(id) || signal.aborted) throw new Error(`${label} session binding changed`);
    return agent;
  }

  async function ask(text, { scope, isCurrent, signal, context, resolveCommand, onAnswer }) {
    signal = AbortSignal.any([signal, lifecycle.signal]);
    const current = () => !signal.aborted && scope === activeScope() && isCurrent();
    const agent = await open(scope, current, signal);
    const valid = () => current() && ownsSession(agent.id);
    const input = { id: randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] };
    const revoke = preset.markInput(agent, input, { isCurrent: valid, context, resolveCommand });
    try {
      const answer = await followNativeImTurn(host, agent, input, signal, onAnswer);
      if (!valid()) throw new Error(`${label} session binding changed`);
      return answer;
    } finally { revoke(); }
  }

  return {
    ownsSession,
    pinCurrent: () => serial(pinCurrent),
    ask: (text, options) => serial(() => ask(text, options)),
    async close() {
      lifecycle.abort();
      await queue;
      await preset.dispose();
    },
  };
}

// Only the answer for the bridge's admitted input goes back to its messenger.
// Do not send an adjacent desktop turn, mixed input or an interrupted response.
export async function followNativeImTurn(host, agent, input, signal, onAnswer) {
  signal.throwIfAborted();
  let turn, ownTurn, admitted = false, failedCompression = false, executed = false, userCount, answer, answerSeq, off, offClaim, abort;
  try {
    return await new Promise((resolve, reject) => {
      abort = () => reject(signal.reason);
      // A rejected inbox claim may close without a user/message event.
      offClaim = agent.ctx.on('agent/inbox/claimed', ({ agent: owner, message, turn: claimedTurn }) => {
        if (owner === agent && message.id === input.id) ownTurn = claimedTurn;
      });
      off = host.on('session/event', (session, { type, data, seq }) => {
        if (session !== agent.session) return;
        if (type === 'turn/start') { turn = data.turn; userCount = 0; }
        if (type === 'user/message' && (!data.source || data.source.kind === 'user')) {
          userCount++;
          if (ownTurn !== undefined && turn === ownTurn && data.id === input.id) admitted = true;
        }
        if (ownTurn === undefined || turn !== ownTurn) return;
        if (type === 'tool/call' || type === 'tool/result') executed = true;
        if (data.turn !== ownTurn) return;
        if (type === 'compaction/end') failedCompression = Boolean(data.error);
        if (type === 'assistant/message' && admitted && !data.interrupted) {
          answerSeq = seq;
          answer = data.message.content.filter(block => block.type === 'text').map(block => block.text).join('').trim();
        } else if (type === 'turn/end') {
          if (data.reason.kind === 'completed' && admitted && answer && userCount === 1) {
            if (Number.isSafeInteger(answerSeq)) onAnswer?.({sessionId:agent.id,seq:answerSeq},answer);
            resolve(answer);
          } else if (((admitted && userCount === 1) || userCount === 0) && isContextFailure(data.reason, failedCompression)) {
            reject(Object.assign(new Error('Native IM context overflow'), { code: overflowCode, executed }));
          } else reject(new Error('Native IM turn did not finish in isolation'));
        }
      });
      signal.addEventListener('abort', abort, { once: true });
      signal.throwIfAborted();
      agent.followup(input);
    });
  } finally {
    off?.();
    offClaim?.();
    signal.removeEventListener('abort', abort);
  }
}
