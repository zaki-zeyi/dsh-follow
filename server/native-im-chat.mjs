import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { answerWithRecovery, overflowCode, recoveryIssue, watchImTurns } from './im-session-recovery.mjs';
import { imSessionRetirement } from './im-session-retirement.mjs';
import { registerNativeImPreset } from './native-im-preset.mjs';

export async function createNativeImChat(host, { nativeSessions, store, setting, activeScope, definition, onSwitch }) {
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
  const retirement = imSessionRetirement({ host, nativeSessions, store, setting, definition, validateHeader });
  const lifecycle = new AbortController();
  let queue = Promise.resolve(), asking = false;
  const serial = work => {
    const result = queue.then(work);
    queue = result.catch(() => {});
    return result;
  };
  const off = watchImTurns({ host, store, setting, ownsSession, isSessionId, failed(id) {
    // A desktop failure can switch the bound chat, never forward desktop input.
    if (!asking) void serial(() => recoverStored(id));
  } });

  function validateHeader(header, id, cwd) {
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
      validateHeader(saved?.header ?? host.agents.get(record.id)?.session.header, record.id, workspace.path);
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

  async function open(scope, isCurrent, signal, replacing) {
    const assertCurrent = () => {
      signal.throwIfAborted();
      if (!scope || !isCurrent()) throw new Error(`${label} session binding changed`);
    };
    assertCurrent();
    const workspace = await nativeSessions.workspace();
    assertCurrent();
    const record = store.setting(setting);
    let id = !replacing && record?.scope === scope && record.workspaceId === workspace.id ? record.id : undefined;
    if (id !== undefined) {
      if (!isSessionId(id)) throw new Error(`Invalid ${label} session binding`);
      const stored = await host.sessionPersistence.stat(id, { signal });
      assertCurrent();
      const live = host.agents.get(id);
      if (!stored && !live && !workspace.sessionIds.includes(id)) id = undefined;
      else validateHeader(stored?.header ?? live?.session.header, id, workspace.path);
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
    validateHeader(agent?.session.header, id, workspace.path);
    if (id !== record?.id) {
      await preset.assertCandidate(agent, id);
      assertCurrent();
      const next = { scope, id, workspaceId: workspace.id };
      if (replacing) {
        retirement.replace(replacing, next);
        onSwitch?.();
      } else store.saveSetting(setting, next);
    }
    await pinCurrent();
    await preset.assertAgent(agent, id);
    if (replacing) await retirement.sweep(replacing.id);
    if (!ownsSession(id) || signal.aborted) throw new Error(`${label} session binding changed`);
    return agent;
  }

  const needsSwitch = record => ['overflow', 'summary_balance', 'compaction'].includes(record?.issue);
  async function switchSession(id, current, signal) {
    const previous = store.setting(setting);
    const matches = () => {
      const active = store.setting(setting);
      return current() && previous?.id === id && active?.id === id && needsSwitch(active) &&
        active.scope === previous.scope && active.workspaceId === previous.workspaceId && ownsSession(id);
    };
    if (!matches()) throw new Error('Stale private session');
    const workspace = nativeSessions.workspaceState();
    const stored = await host.sessionPersistence.stat(id, { signal });
    validateHeader(stored?.header ?? host.agents.get(id)?.session.header, id, workspace.path);
    const idle = () => {
      const agent = host.agents.get(id);
      return !agent || (agent.status !== 'running' && !agent.inbox?.nextTurn?.length && !agent.inbox?.nextStep?.length);
    };
    // turn/end can precede the agent's transition to idle. Do not take over
    // while a desktop turn is running or another input is queued.
    for (let i = 0; !idle() && matches() && i < 40; i++) await delay(25, undefined, { signal });
    return open(previous.scope, () => matches() && idle(), signal, previous);
  }

  async function recoverStored(id) {
    const current = store.setting(setting);
    if (!needsSwitch(current) || current.id !== id || !ownsSession(id) || lifecycle.signal.aborted) return;
    await switchSession(id, () => !lifecycle.signal.aborted, lifecycle.signal);
  }

  async function ask(text, { scope, isCurrent, signal, context, resolveCommand }) {
    signal = AbortSignal.any([signal, lifecycle.signal]);
    const current = () => !signal.aborted && scope === activeScope() && isCurrent();
    const record = store.setting(setting);
    let agent = needsSwitch(record) && ownsSession(record.id) && record.scope === scope
      ? await switchSession(record.id, current, signal)
      : await open(scope, current, signal);
    let invoked = false;
    const dispatch = resolveCommand && ((...args) => { invoked = true; return resolveCommand(...args); });
    async function send() {
      const owner = agent;
      const valid = () => current() && ownsSession(owner.id);
      const input = { id: randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] };
      const revoke = preset.markInput(owner, input, { isCurrent: valid, context, resolveCommand: dispatch });
      try {
        const answer = await followNativeImTurn(host, owner, input, signal);
        if (!valid()) throw new Error(`${label} session binding changed`);
        return answer;
      } finally { revoke(); }
    }
    return answerWithRecovery(send, async () => {
      agent = await switchSession(agent.id, current, signal);
    }, current, () => invoked);
  }

  return {
    ownsSession,
    pinCurrent: () => serial(async () => {
      await retirement.sweep();
      const record = store.setting(setting);
      if (needsSwitch(record)) {
        try { await recoverStored(record.id); } catch { /* Recheck on the next verified message. */ }
      }
      await pinCurrent();
    }),
    ask: (text, options) => serial(async () => {
      asking = true;
      try { return await ask(text, options); }
      finally { asking = false; }
    }),
    async close() {
      lifecycle.abort();
      off();
      await queue;
      await retirement.close();
      await preset.dispose();
    },
  };
}

// Only the answer for the bridge's admitted input goes back to its messenger.
// Do not send an adjacent desktop turn, mixed input or an interrupted response.
export async function followNativeImTurn(host, agent, input, signal) {
  signal.throwIfAborted();
  let turn, ownTurn, admitted = false, failedCompression = false, executed = false, userCount, answer, off, offClaim, abort;
  try {
    return await new Promise((resolve, reject) => {
      abort = () => reject(signal.reason);
      // A rejected inbox claim may close without a user/message event.
      offClaim = agent.ctx.on('agent/inbox/claimed', ({ agent: owner, message, turn: claimedTurn }) => {
        if (owner === agent && message.id === input.id) ownTurn = claimedTurn;
      });
      off = host.on('session/event', (session, { type, data }) => {
        if (session !== agent.session) return;
        if (type === 'turn/start') { turn = data.turn; userCount = 0; }
        if (type === 'user/message' && (!data.source || data.source.kind === 'user')) {
          userCount++;
          if (ownTurn !== undefined && turn === ownTurn && data.id === input.id) admitted = true;
        }
        if (ownTurn === undefined || turn !== ownTurn) return;
        if (type === 'tool/call' || type === 'tool/result' || type === 'assistant/message') executed = true;
        if (data.turn !== ownTurn) return;
        if (type === 'compaction/end') failedCompression = Boolean(data.error);
        if (type === 'assistant/message' && admitted && !data.interrupted) {
          answer = data.message.content.filter(block => block.type === 'text').map(block => block.text).join('').trim();
        } else if (type === 'turn/end') {
          if (data.reason.kind === 'completed' && admitted && answer && userCount === 1) resolve(answer);
          else if (((admitted && userCount === 1) || userCount === 0) && recoveryIssue(data.reason, failedCompression)) {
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
