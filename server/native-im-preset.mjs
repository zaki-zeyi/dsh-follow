import { workbenchOperations } from './im-workbench-actions.mjs';
import { randomUUID } from 'node:crypto';

export const nativeImPreset = 'standard';
const reject = () => ({ kind: 'reject' });
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function defineNativeImChannel({ channel, label, title, basePrompt, localPrompt, bridgePrompt, validContext = () => true }) {
  const prefix = `session-${channel}-`;
  return {
    legacyPreset: `dsh-follow-${channel}-chat`, channel, label, title, basePrompt, localPrompt, bridgePrompt, validContext,
    makeSessionId: () => `${prefix}${randomUUID()}`,
    isSessionId: id => typeof id === 'string' && id.startsWith(prefix) && uuid.test(id.slice(prefix.length)),
  };
}

// The native agent loop owns planning, tool dispatch and the final answer.
// Keep the existing single-operation envelope and validate it at the API boundary.
export function workbenchTool(channel, invoke) {
  const feishu = channel === 'feishu';
  const actions = feishu ? ['workbench', 'read_daily', 'request_retry', 'confirm_retry'] : ['workbench'];
  return {
    name: 'workbench', host: 'independent',
    description: '资讯追踪工作台。operation 和 args 的含义见工作台接口说明。返回本次操作结果。',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        action: { type: 'string', enum: actions, default: 'workbench' },
        operation: { type: 'string', enum: workbenchOperations },
        args: { type: 'object', additionalProperties: true },
        ...(feishu && { kind: { type: 'string', enum: ['daily', 'weekly'] }, date: { type: 'string' } }),
      },
      required: feishu ? [] : ['operation', 'args'],
    },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    async execute(input, exec) {
      const payload = { action: 'workbench', ...input };
      if (!actions.includes(payload.action)) return '无法识别工作台操作。';
      return await invoke(JSON.stringify(payload), exec) ?? '无法识别工作台操作。';
    },
  };
}

function plainUserText(message) {
  return message?.role === 'user' && typeof message.id === 'string' && message.id.length > 0
    && message.source?.kind === 'user' && Array.isArray(message.content) && message.content.length > 0
    && message.content.every(block => block?.type === 'text' && typeof block.text === 'string'
      && Object.keys(block).length === 2)
    && message.content.some(block => block.text.trim());
}

function bridgeText(input) {
  if (plainUserText(input) && input.content.length === 1 && Object.keys(input.source).length === 1) {
    return input.content[0].text;
  }
  return undefined;
}

function localInput(message) {
  return plainUserText(message) && !('principal' in message.source)
    && typeof message.source.rpcId === 'string' && message.source.rpcId.length > 0
    && Object.keys(message.source).every(key => key === 'kind' || key === 'rpcId' || key === 'clientTimeZone');
}

// Only use native chat when the host can compose its standard tools and
// validate the current channel session. Never register an empty stand-in.
export function supportsNativeIm(host) {
  const presets = host.agentPresets;
  return Boolean(host.sessionPersistence?.stat && presets?.presetForSession &&
    presets.acquireScope && presets.composedPreset && host.agents?.list && host.on &&
    presets.definitions?.has?.(nativeImPreset));
}

/** Guard fresh and resumed native Sessions before the host releases queued
 * work. The channel supplies the current binding and marks its exact input. */
export async function attachNativeIm(ctx, definition, canChat) {
  const { isSessionId, label, basePrompt, localPrompt, bridgePrompt, workspacePrompt, validContext } = definition;
  const denial = `This ${label} session is unavailable.`;
  const presets = ctx.agentPresets;
  if (typeof canChat !== 'function' || !supportsNativeIm(ctx)) throw new Error(denial);
  const init=definition.init ?? {};
  const states = new WeakMap();
  const live = new Set();
  let revision, enabled = false, stopCreated, stopFallback, logWatcher;
  let logExclusionActive = false;
  const hasLogService = () => ctx.get?.('sessionLogDeepSeek') !== undefined;

  const assertComposition = (agent, expected) => {
    const { session } = agent;
    const header = session?.header;
    if (!enabled || (hasLogService() && !logExclusionActive)
      || !isSessionId(expected) || agent.id !== expected || session?.id !== expected
      || header?.id !== expected || header.origin !== undefined || header.isSeeded || header.parentSession
      || header.agentPreset !== nativeImPreset || session.inheritedEventCount !== 0
      || presets.composedPreset(agent.ctx) !== nativeImPreset
      || presets.presetForSession(session) !== nativeImPreset) throw new Error(denial);
  };

  async function assertRevision() {
    const lease = await presets.acquireScope(nativeImPreset);
    try {
      if (!enabled || lease.key !== revision) throw new Error(denial);
    } finally {
      await lease[Symbol.asyncDispose]();
    }
  }

  const assertBound = (agent, expected) => {
    assertComposition(agent, expected);
    const state = states.get(agent);
    if (!state || state.switched || canChat(expected) !== true) {
      throw new Error(denial);
    }
    return state;
  };

  async function assertAgent(agent, expectedSessionId) {
    assertBound(agent, expectedSessionId);
    await assertRevision();
    assertBound(agent, expectedSessionId);
  }

  // Standard is shared with ordinary DSH sessions. Only the reserved channel
  // namespace is ours. Block descendants from inheriting a verified chat.
  const relevant = agent => isSessionId(agent?.id) || isSessionId(agent?.session?.header?.parentSession);

  function discardUnverified(agent, marks) {
    // DSH can return inputs to the inbox after assembly fails. A recovered
    // IM input has no live verification mark and must not block a new turn.
    // Leave native RPC inputs (and all admitted history) to the host.
    for (const input of [...agent.inbox.nextTurn, ...agent.inbox.nextStep]) {
      if (!marks.has(input.id) && bridgeText(input) !== undefined) agent.inbox.remove(input.id);
    }
  }

  function install(agent) {
    if (states.has(agent)) return;
    const dispose = [];
    try { register(agent, dispose); }
    catch (error) {
      states.delete(agent);
      live.delete(agent);
      for (const off of dispose.reverse()) {
        try { off?.(); } catch { /* Session admission remains blocked. */ }
      }
      throw error;
    }
  }

  function register(agent, dispose) {
    const scope = agent.ctx;
    const marks = new Map();
    const state = { marks, claim: undefined, switched: false };
    const isBridge = (message, mark) => mark !== undefined && bridgeText(message) === mark.text && mark.isCurrent() === true;
    // Registered on this agent's scope, never the global tool registry.
    // A desktop input or a stale invocation has no live IM authority.
    dispose.push(scope.tools.register(workbenchTool(definition.channel, async (command, exec) => {
      const claim = state.claim;
      const mark = claim?.mark;
      const valid = () => enabled && exec.agent === agent && !exec.signal.aborted
        && claim?.admitted && claim.count === 1 && claim === state.claim
        && mark?.resolveCommand && marks.get(claim.id) === mark && mark.isCurrent();
      if (!valid()) throw new Error(denial);
      await assertAgent(agent, agent.id);
      if (!valid()) throw new Error(denial);
      const result = await mark.resolveCommand(command, exec.signal, exec.callId);
      if (!valid()) throw new Error(denial);
      return result;
    })));
    dispose.push(scope.systemPrompt.section({ name: `workbench-im-${definition.channel}`, order: 0, interpolate: false,
      text: ({ agent: owner }) => {
        const claim = state.claim;
        const prompt = owner === agent && claim?.mark && claim.count === 1 && claim.mark.isCurrent()
          ? `${basePrompt}\n${bridgePrompt(claim.mark.context)}` : localPrompt;
        if (!enabled || canChat(agent.id) !== true) return '';
        return `${prompt}\nReply in the language of the latest user message unless asked otherwise. Keep required commands, confirmation codes and tool arguments verbatim.\n${workspacePrompt()}`;
      },
    }));
    dispose.push(scope.on('session/event', (session, event) => {
      if (session !== agent.session) return;
      if (event.type === 'turn/start' || event.type === 'turn/end') state.claim = undefined;
      if (event.type === 'agent-preset/selected' && event.data.agentPreset !== nativeImPreset) state.switched = true;
    }));
    // The durable inbox clones queued values. Match the exact agent, id, source
    // shape and text before assembly, not the original JS object's identity.
    dispose.push(scope.on('agent/inbox/claimed', ({ agent: owner, message, turn }) => {
      if (owner !== agent) return;
      const known = marks.get(message.id);
      const mark = isBridge(message, known) ? known : undefined;
      state.claim = state.claim?.turn === turn
        ? { turn, count: state.claim.count + 1 }
        : { turn, count: 1, id: message.id, mark };
    }));
    dispose.push(scope.on('agent/pre-step', async ({ agent: owner, messages, turn, signal }, next) => {
      if (owner !== agent) return next();
      const claim = state.claim;
      const authorized = () => {
        if (signal.aborted || !claim || state.claim !== claim || claim.turn !== turn || claim.count !== 1) return false;
        if (claim.mark && (marks.get(claim.id) !== claim.mark || !claim.mark.isCurrent())) return false;
        if (!messages.length) return claim.admitted;
        const [message] = messages;
        return messages.length === 1 && message.id === claim.id
          && (claim.mark ? isBridge(message, claim.mark) : localInput(message));
      };
      if (!authorized()) return reject();
      try { await assertAgent(agent, agent.id); } catch { return reject(); }
      const decision = await next();
      if (decision.kind !== 'enter' || !authorized()) return reject();
      try { await assertAgent(agent, agent.id); } catch { return reject(); }
      if (!authorized()) return reject();
      claim.admitted = true;
      return decision;
    }, { prepend: true }));
    state.cleanup = () => { for (const off of dispose.splice(0)) off?.(); marks.clear(); };
    states.set(agent, state);
    live.add(agent);
    scope.effect(() => () => { live.delete(agent); marks.clear(); });
  }

  try {
    // Official DeepSeek adapters can upload the durable log separately from
    // model context (even rejected inbox items). Exclude this namespace before
    // any turn. The injection follows an optional provider across reloads.
    init.step='log_exclusion';
    logWatcher = ctx.inject?.(['sessionLogDeepSeek'], function nativeImLogExclusion(scope) {
      scope.effect(() => {
        if (typeof scope.sessionLogDeepSeek.registerExclusion !== 'function') return;
        const unexclude = scope.sessionLogDeepSeek.registerExclusion(({ sessionId }) => isSessionId(sessionId));
        logExclusionActive = true;
        return async () => { logExclusionActive = false; await unexclude(); };
      });
    });
    if (hasLogService()) {
      await logWatcher;
      if (!logExclusionActive) throw new Error(denial);
    }
    // Unverified or inherited channel sessions cannot run as ordinary chats.
    init.step='admission';
    stopFallback = ctx.on('agent/pre-step', ({ agent }, next) =>
      relevant(agent) && (!enabled || !states.has(agent)) ? Promise.resolve(reject()) : next(), { prepend: true });
    // DSH awaits agent/created before releasing queued work on create and resume.
    stopCreated = ctx.on('agent/created', async ({ agent }) => {
      if (!relevant(agent)) return;
      assertComposition(agent, agent.id);
      install(agent);
      await assertRevision();
      assertComposition(agent, agent.id);
      const state = states.get(agent);
      if (canChat(agent.id) === true) discardUnverified(agent, state.marks);
    }, { prepend: true });
    init.step='preset';
    let lease;
    try { lease=await presets.acquireScope(nativeImPreset); }
    catch {
      init.retried=true;
      await new Promise(resolve=>setTimeout(resolve,250));
      lease=await presets.acquireScope(nativeImPreset);
    }
    revision = lease.key;
    await lease[Symbol.asyncDispose]();
    init.step='live_agents';
    // Hot reload must not install tools on a live legacy or unrelated agent.
    for (const agent of ctx.agents.list()) {
      if (isSessionId(agent.id) && agent.session.header.agentPreset === nativeImPreset) install(agent);
    }
    enabled = true;
    init.result='ready';
  } catch (error) {
    init.error=error?.name;
    init.code=error?.code;
    init.result='failed';
    for (const agent of live) states.get(agent)?.cleanup();
    stopCreated?.();
    // Only isolate an optional channel after privacy and admission guards
    // have been installed. Keep denying all its sessions until disposal.
    if (definition.init && typeof stopFallback==='function' && ['preset','live_agents'].includes(init.step)) {
      init.result='degraded';
      return {degraded:true,async dispose(){ stopFallback(); await logWatcher?.dispose(); }};
    }
    stopFallback?.();
    await Promise.allSettled([logWatcher?.dispose()]);
    throw error;
  }

  return {
    assertAgent,
    async assertCandidate(agent, id) {
      assertComposition(agent, id);
      await assertRevision();
      assertComposition(agent, id);
      const state = states.get(agent);
      if (!state || state.switched) throw new Error(denial);
    },
    markInput(agent, input, { isCurrent, context, resolveCommand } = {}) {
      const state = assertBound(agent, agent.id);
      const text = bridgeText(input);
      if (text === undefined || typeof isCurrent !== 'function' || isCurrent() !== true
        || !validContext(context) || state.marks.has(input.id)) throw new Error(denial);
      discardUnverified(agent, state.marks);
      const { id } = input;
      const mark = { text, isCurrent, context, resolveCommand };
      state.marks.set(id, mark);
      return () => {
        if (state.marks.get(id) !== mark) return;
        state.marks.delete(id);
        // Remove only this bridge input if it timed out or was restored to
        // the inbox before admission. A completed input is no longer queued.
        agent.inbox.remove(id);
      };
    },
    async dispose() {
      enabled = false;
      for (const agent of live) {
        states.get(agent)?.cleanup();
        agent.cancel({ kind: 'disposed' }, { keepInbox: true });
      }
      stopCreated?.();
      stopFallback?.();
      await logWatcher?.dispose();
    },
  };
}
