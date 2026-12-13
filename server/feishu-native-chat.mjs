import { createHash, randomUUID } from 'node:crypto';
import { isRegisteredFeishuApplication } from './feishu-application.mjs';
import { FEISHU_NATIVE_PRESET_ID, isFeishuNativeSessionId, makeFeishuNativeSessionId, registerFeishuNativePreset } from './feishu-native-preset.mjs';

const setting = 'feishu-native-session';
const title = '飞书会话';
const scopeOf = (app, root) => createHash('sha256')
  .update(JSON.stringify([app.mode, app.appId, app.profile, app.ownerOpenId, root])).digest('hex');

// Both channels use the same native system/turn history. Only Feishu-origin
// turns opt into the narrow report intent contract; DSH inputs never dispatch it.
export function feishuReportPrompt(date) {
  return `北京时间今天是 ${date}。只处理最新输入，不重复执行历史请求。\n` +
    `普通聊天直接输出自然语言，不要包一层 JSON。如果用户明确要获取公司追踪日报，仅输出 {"action":"read_daily"}（最近五份），或附 "date":"YYYY-MM-DD"（北京时间发送日），日期不确定先追问。` +
    `如果用户明确要重试一份失败的公司日报或周报且能确定发送日，仅输出 {"action":"request_retry","kind":"daily","date":"YYYY-MM-DD"}，周报用 "weekly"。不要声称已开始重试。` +
    `当最新消息是「（已输入飞书确认码）」时，仅输出 {"action":"confirm_retry"}；不要生成或猜测确认码。`;
}

export async function createFeishuNativeChat(host, service) {
  const { nativeSessions, binding, store } = service;
  const activeScope = () => {
    const app = binding.applicationSnapshot();
    return isRegisteredFeishuApplication(app) ? scopeOf(app, service.feishuSettings(app).folderToken) : null;
  };
  const preset = await registerFeishuNativePreset(host, {
    feishuPrompt: feishuReportPrompt,
    canChat(id) {
      const record = store.setting(setting), workspace = nativeSessions.workspaceState();
      return record?.id === id && record.scope === activeScope()
        && workspace?.id === record.workspaceId && workspace.sessionIds.includes(id);
    },
  });

  async function open(app, root, isCurrent, signal) {
    const assertCurrent = () => {
      signal.throwIfAborted();
      if (!isCurrent()) throw new Error('Feishu session binding changed');
    };
    assertCurrent();
    const scope = scopeOf(app, root);
    const workspace = await nativeSessions.workspace();
    assertCurrent();
    const record = store.setting(setting);
    let id = record?.scope === scope && record.workspaceId === workspace.id ? record.id : undefined;
    if (id !== undefined) {
      if (!isFeishuNativeSessionId(id)) throw new Error('Invalid Feishu session binding');
      const stored = await host.sessionPersistence.stat(id, { signal });
      assertCurrent();
      const live = host.agents.get(id);
      if (!stored && !live && !workspace.sessionIds.includes(id)) id = undefined;
      else validateHeader(stored?.header ?? live?.session.header, id, workspace.path);
    }
    if (!id) {
      const requested = makeFeishuNativeSessionId();
      const created = await host.sessionController.create({ workspaceId: workspace.id,
        sessionId: requested, agentPreset: FEISHU_NATIVE_PRESET_ID });
      assertCurrent();
      if (created.sessionId !== requested || created.agentPreset !== FEISHU_NATIVE_PRESET_ID) throw new Error('Unexpected Feishu session');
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
      host.permissionPresets.set(agent.session, 'read-only');
      store.saveSetting(setting, { scope, id, workspaceId: workspace.id });
    }
    await preset.assertAgent(agent, id);
    assertCurrent();
    return agent;
  }

  return {
    async ask(text, date, { signal, app, root, isCurrent }) {
      const stop = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
      const agent = await open(app, root, isCurrent, stop);
      // Confirmations remain usable by the original Feishu dispatcher, but
      // never store the actual digits in the shared model conversation.
      const content = [{ type: 'text', text: /^\d{6}$/.test(text) ? '（已输入飞书确认码）' : text }];
      const input = { id: randomUUID(), role: 'user', source: { kind: 'user' }, content };
      const revoke = preset.markFeishuInput(agent, input, { isCurrent: () => !stop.aborted && isCurrent(), date });
      try { return await followFeishuTurn(host, agent, input, stop); }
      finally { revoke(); }
    },
    close: () => preset.dispose(),
  };
}

function validateHeader(header, id, cwd) {
  if (header?.id !== id || header.cwd !== cwd || header.origin || header.parentSession || header.isSeeded
    || header.agentPreset !== FEISHU_NATIVE_PRESET_ID) throw new Error('Invalid Feishu workspace session');
}

// The host can already have desktop input queued. Deliver only the completed
// answer whose turn actually admitted this exact Feishu message, never the
// neighboring desktop turn's response or a partial/cancelled result.
export async function followFeishuTurn(host, agent, input, signal) {
  signal.throwIfAborted();
  let turn, claimedTurn, admitted, answer, off, stopClaim, abort;
  try {
    return await new Promise((resolve, reject) => {
      abort = () => reject(signal.reason);
      // A failure can end the turn before an input becomes a durable message.
      // Claims identify that failure without treating it as admitted content.
      stopClaim = agent.ctx.on('agent/inbox/claimed', ({ agent: owner, message, turn }) => {
        if (owner === agent && message.id === input.id) claimedTurn = turn;
      });
      off = host.on('session/event', (session, { type, data }) => {
        if (session !== agent.session) return;
        if (type === 'turn/start') turn = data.turn;
        if (claimedTurn === undefined || turn !== claimedTurn) return;
        if (type === 'user/message' && data.id === input.id) admitted = true;
        if (data.turn !== claimedTurn) return;
        if (type === 'assistant/message' && admitted && !data.interrupted) {
          answer = data.message.content.filter(block => block.type === 'text').map(block => block.text).join('').trim();
        } else if (type === 'turn/end') {
          if (data.reason.kind === 'completed' && answer) resolve(answer);
          else reject(new Error('Feishu turn did not finish'));
        }
      });
      signal.addEventListener('abort', abort, { once: true });
      signal.throwIfAborted();
      agent.followup(input);
    });
  } finally {
    off?.();
    stopClaim?.();
    signal.removeEventListener('abort', abort);
  }
}
