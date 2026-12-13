import { visibleReplyStream } from './im-visible-reply.mjs';
import { randomUUID } from 'node:crypto';

const reject = () => ({ kind: 'reject' });
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function defineNativeImPreset({ channel, label, title, basePrompt, localPrompt, bridgePrompt, validContext = () => true }) {
  const prefix = `session-${channel}-`;
  return {
    id: `dsh-follow-${channel}-chat`, label, title, basePrompt, localPrompt, bridgePrompt, validContext,
    makeSessionId: () => `${prefix}${randomUUID()}`,
    isSessionId: id => typeof id === 'string' && id.startsWith(prefix) && uuid.test(id.slice(prefix.length)),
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

function hasCleanHistory(session, { basePrompt, id }) {
  // The Agent Loop builds its request from this surface. Never let a stale
  // or externally changed session replay a tool call, local injection or file.
  return session.deriveMessages().every(message => {
    if (message.role === 'user') return localInput(message) || bridgeText(message) !== undefined;
    if (message.role === 'system') {
      if (message.source?.kind !== 'system-prompt') return false;
      if (message.content.length === 0) return true;
      if (message.source.sections === undefined) {
        // 0.2 records only the rendered text, without attribution metadata.
        return message.content.length === 1 && message.content[0].type === 'text'
          && message.content[0].text.startsWith(`${basePrompt}\n当前输入来自`);
      }
      return message.source.complete === true && message.source.sections.length === 1
        && message.source.sections[0].name === id
        && message.content.every(block => block.type === 'text');
    }
    return message.role === 'assistant' && message.source?.kind === 'model'
      && message.content.every(block => block.type === 'text' || block.type === 'reasoning');
  });
}

function isolateTools(tools, agent, denial, noTools) {
  tools.guard(() => noTools);
  tools.restrict({ allow: [] });
  if (typeof tools.setRoot === 'function' && typeof tools.getAll === 'function') {
    // 0.3 captures declarations through the root, including program entry
    // points which are not expressible as individual restricted tool names.
    tools.setRoot({
      include: () => () => {},
      register() { throw new Error(noTools); },
      get: () => undefined,
      getAll: () => [],
    });
    return capture => tools.getAll(agent).length === 0
      && (capture === undefined || capture.toolStep?.declarations?.length === 0);
  }
  if (typeof tools.setExecutor !== 'function' || typeof tools.schemas !== 'function') throw new Error(denial);
  tools.setExecutor({ describe: () => ({ schemas: [] }), async execute() { throw new Error(noTools); } });
  return capture => tools.schemas(agent, capture?.toolSet).length === 0
    && (capture === undefined || capture.toolSet?.view(agent).size === 0);
}

/** Guard fresh and resumed native Sessions before the host releases queued
 * work. The channel supplies the current binding and marks its exact input. */
export async function registerNativeImPreset(ctx, definition, canChat) {
  const { id: presetId, isSessionId, label, title, basePrompt, localPrompt, bridgePrompt, validContext } = definition;
  const denial = `This ${label} session is unavailable or not safely isolated.`;
  const noTools = `Tools are disabled for ${label} chat sessions.`;
  const presets = ctx.agentPresets;
  if (typeof canChat !== 'function' || !presets?.register || !presets.acquireScope || !presets.composedPreset || !presets.presetForSession
    || !ctx.agents?.list || typeof ctx.on !== 'function') throw new Error(denial);
  const states = new WeakMap();
  const live = new Set();
  let revision, enabled = false, unregister, stopCreated, stopFallback, stopStream, logWatcher;
  let logExclusionActive = false;
  const hasLogService = () => ctx.get?.('sessionLogDeepSeek') !== undefined;

  const assertComposition = (agent, expected) => {
    const { session } = agent;
    const header = session?.header;
    if (!enabled || (hasLogService() && !logExclusionActive)
      || !isSessionId(expected) || agent.id !== expected || session?.id !== expected
      || header?.id !== expected || header.origin !== undefined || header.isSeeded || header.parentSession
      || header.agentPreset !== presetId || session.inheritedEventCount !== 0
      || presets.composedPreset(agent.ctx) !== presetId
      || presets.presetForSession(session) !== presetId) throw new Error(denial);
  };

  async function assertRevision() {
    const lease = await presets.acquireScope(presetId);
    try {
      if (!enabled || lease.key !== revision) throw new Error(denial);
    } finally {
      await lease[Symbol.asyncDispose]();
    }
  }

  const assertBound = (agent, expected) => {
    assertComposition(agent, expected);
    const state = states.get(agent);
    if (!state || !state.emptyTools() || state.switched || canChat(expected) !== true || !hasCleanHistory(agent.session, definition)) {
      throw new Error(denial);
    }
    return state;
  };

  async function assertAgent(agent, expectedSessionId) {
    assertBound(agent, expectedSessionId);
    await assertRevision();
    assertBound(agent, expectedSessionId);
  }

  const relevant = agent => isSessionId(agent.id)
    || isSessionId(agent.session.header.parentSession)
    || agent.session.header.agentPreset === presetId
    || presets.composedPreset(agent.ctx) === presetId;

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
    const scope = agent.ctx;
    const emptyTools = isolateTools(scope.tools, agent, denial, noTools);
    const marks = new Map();
    const state = { emptyTools, marks, claim: undefined, switched: false };
    const isBridge = (message, mark) => mark !== undefined && bridgeText(message) === mark.text && mark.isCurrent() === true;
    scope.systemPrompt.suppressRuntimeContext();
    // These providers describe tools and delegation this session cannot use.
    // Some, including the Codex subscription's Ultra guidance, are registered
    // as required even when the selected model does not use that feature.
    // Shadow the registrations per agent: DSH can restore required providers
    // during both the assembly waterfall and the last refresh before admission.
    for (const name of ['working-directory:current', 'tool-exec-host:current', 'feishu:cli',
      'timeline:state', 'timeline:maintenance', 'subagent:identity',
      'dsh-codex-subscription:ultra']) {
      scope.systemPrompt.context({ name, order: 0, text: '', interpolate: false });
    }
    scope.systemPrompt.section({ name: presetId, order: 0, complete: true, interpolate: false,
      text: ({ agent: owner }) => {
        const claim = state.claim;
        if (owner !== agent || !claim?.mark || claim.count !== 1 || claim.mark.isCurrent() !== true) return localPrompt;
        return `${basePrompt}\n${bridgePrompt(claim.mark.context)}`;
      },
    });
    scope.on('session/event', (session, event) => {
      if (session !== agent.session) return;
      if (event.type === 'turn/start' || event.type === 'turn/end') state.claim = undefined;
      if (event.type === 'agent-preset/selected' && event.data.agentPreset !== presetId) state.switched = true;
    });
    // The durable inbox clones queued values. Match the exact agent, id, source
    // shape and text before assembly, not the original JS object's identity.
    scope.on('agent/inbox/claimed', ({ agent: owner, message, turn }) => {
      if (owner !== agent) return;
      const known = marks.get(message.id);
      const mark = isBridge(message, known) ? known : undefined;
      state.claim = state.claim?.turn === turn
        ? { turn, count: state.claim.count + 1 }
        : { turn, count: 1, id: message.id, mark };
    });
    scope.on('system-prompt/assemble', async (assembly, capture, next) => {
      if (capture.agent === agent && (capture.toolStep !== undefined || capture.toolSet !== undefined)) {
        if (!emptyTools(capture)) throw new Error(noTools);
        // Suppression has already excluded optional registered contexts, which
        // the Host also removes from waterfall output. Required providers would
        // survive suppression (and refresh on 0.3), so refuse that composition.
        if (assembly.contexts.length > 0) throw new Error(`Unexpected required runtime context in ${label} chat session.`);
      }
      return next();
    }, { prepend: true });
    scope.on('agent/pre-step', async ({ agent: owner, messages, turn, signal }, next) => {
      if (owner !== agent) return next();
      // No autonomous continuations, attachment expansion, mixed-channel
      // batches or unknown senders, even when they share this workbench.
      if (messages.length !== 1) return reject();
      const [message] = messages;
      const claim = state.claim;
      const mark = marks.get(message.id);
      const isAuthorized = () => claim?.turn === turn && claim.count === 1 && claim.id === message.id
        && (mark === undefined ? localInput(message)
          : claim.mark === mark && marks.get(message.id) === mark && isBridge(message, mark));
      if (!isAuthorized()) return reject();
      try { await assertAgent(agent, agent.id); } catch { return reject(); }
      // Keep downstream rejection decisions (including host archive policy),
      // but never submit instructions or references they appended/replaced.
      const decision = await next();
      if (decision.kind !== 'enter' || !decision.messages.some(entry => entry.id === message.id)
        || !isAuthorized() || signal.aborted) return reject();
      try { await assertAgent(agent, agent.id); } catch { return reject(); }
      if (!isAuthorized() || signal.aborted) return reject();
      return { ...decision, messages: [message] };
    }, { prepend: true });
    states.set(agent, state);
    live.add(agent);
    scope.effect(() => () => { live.delete(agent); marks.clear(); });
  }

  try {
    // Official DeepSeek adapters can upload the durable log separately from
    // model context (even rejected inbox items). Exclude this namespace before
    // any turn. The injection follows an optional provider across reloads.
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
    // A host action can bind a preset to an already-published ordinary agent.
    // Never admit work under this preset without our prepublication setup.
    stopFallback = ctx.on('agent/pre-step', ({ agent }, next) =>
      relevant(agent) && !states.has(agent) ? Promise.resolve(reject()) : next(), { prepend: true });
    stopStream = ctx.on('llm/stream', (request, next) => {
      if (!isSessionId(request.sessionId)) return next();
      const agent = ctx.agents.get(request.sessionId);
      const state = states.get(agent);
      if (!state) return next();
      const claim = state.claim;
      const message = request.messages?.at(-1);
      const resolve = async (command, signal) => {
        const mark = claim?.mark;
        if (!enabled || !mark || claim.count !== 1 || state.claim !== claim || state.marks.get(claim.id) !== mark
          || message?.id !== claim.id || bridgeText(message) !== mark.text || !mark.isCurrent() || !mark.resolveCommand) return;
        assertBound(agent, request.sessionId);
        mark.reply ??= Promise.resolve(mark.resolveCommand(command, signal));
        return mark.reply;
      };
      return visibleReplyStream(next(), resolve, request.signal);
    }, { global: true, prepend: true });
    // Both supported Host versions serially await agent/created before any
    // queued work is released, on fresh creation and every cold resume.
    stopCreated = ctx.on('agent/created', async ({ agent }) => {
      if (!relevant(agent)) return;
      assertComposition(agent, agent.id);
      install(agent);
      await assertRevision();
      assertComposition(agent, agent.id);
      const state = states.get(agent);
      if (!state?.emptyTools() || !hasCleanHistory(agent.session, definition)) throw new Error(denial);
      if (canChat(agent.id) === true) discardUnverified(agent, state.marks);
    }, { prepend: true });
    unregister = await presets.register({ id: presetId, name: `${title}（仅文本）`, plugins: [] });
    const lease = await presets.acquireScope(presetId);
    revision = lease.key;
    await lease[Symbol.asyncDispose]();
    // On a plugin reload, guard any matching already-live ordinary sessions
    // as well. A foreign or switched composition is never admitted by the gate.
    for (const agent of ctx.agents.list()) if (relevant(agent)) install(agent);
    enabled = true;
  } catch (error) {
    stopStream?.();
    stopCreated?.();
    stopFallback?.();
    await Promise.allSettled([unregister?.(), logWatcher?.dispose()]);
    throw error;
  }

  return {
    assertAgent,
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
      enabled = false; // Per-Agent safety gates remain until those Agents retire.
      for (const agent of live) {
        states.get(agent)?.marks.clear();
        agent.cancel({ kind: 'disposed' }, { keepInbox: true });
      }
      stopStream?.();
      stopCreated?.();
      stopFallback?.();
      await unregister?.();
      await logWatcher?.dispose();
    },
  };
}
