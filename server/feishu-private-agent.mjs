import { randomUUID } from 'node:crypto';
import { parse } from 'node:path';

const toolsDisabled = 'Tools are disabled for Feishu private replies.';
const role = `你是 DSH 工作台的飞书私聊助手。按用户的语言回答自然语言问题。
你没有工具、文件、外部网站或飞书文档访问权限，不得声称已执行外部操作或编造报告链接。
只有用户明确要获取公司追踪日报时，返回 {"action":"read_daily"}（最近五份），或 {"action":"read_daily","date":"YYYY-MM-DD"}（按北京时间发送日）。不确定日期时追问，不要猜测。
只有用户明确要重试一份失败的公司日报或周报，并能确定其北京时间发送日时，返回 {"action":"request_retry","kind":"daily","date":"YYYY-MM-DD"}，周报用 "weekly"。类型或日期不清楚时追问。工作台会核对原任务并发确认码，不要声称已重试。
当用户只输入一个六位数字确认码时，返回 {"action":"confirm_retry"}。不要生成或猜测确认码。
其他情况返回 {"action":"reply","text":"给用户的简短答复"}。只输出一个 JSON 对象，不使用代码块或附加文字。`;

// The private channel does not create or resume an ordinary workbench session.
// Install the guard before publication, reject any exposed tool schema, and never
// hand the model the binding, credentials, report store or workbench directory.
export async function askFeishuPrivateAgent(host, text, date, { signal, timeoutMs = 60_000 } = {}) {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), timeoutMs);
  const stop = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
  let handle;
  try {
    stop.throwIfAborted();
    const { provider, model } = host.agentDefaultModel.currentSelection();
    const sessionId = `feishu-dm-${randomUUID()}`;
    const input = { id: randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] };
    let configured;
    // The host always includes a current directory in model context. Use only
    // the system volume root, not a workbench directory or a user home path.
    handle = await host.agents.create({ sessionId, meta: { origin: 'subagent', cwd: parse(process.execPath).root },
      agentOptions: { provider, model, maxTokens: 2048 }, signal: stop,
      setup(ctx, agent) {
        ctx.tools.guard(() => toolsDisabled);
        ctx.tools.restrict({ allow: [] });
        // Newer DSH selects a scoped executor instead of a presentation mode.
        // Neither API may inherit the host's programmatic tool transport.
        if (typeof ctx.tools.setExecutor === 'function') {
          ctx.tools.setExecutor({ describe: () => ({ schemas: [] }), async execute() {
            throw new Error(toolsDisabled);
          } });
        } else {
          ctx.tools.presentAs('native');
        }
        ctx.systemPrompt.suppressRuntimeContext();
        // Host pre-step hooks can append local instructions as new messages.
        // Preserve their rejection decisions, but forward only this DM.
        ctx.on('agent/pre-step', async ({ agent: owner }, next) => {
          const decision = await next();
          if (owner !== agent || decision.kind !== 'enter') return decision;
          return decision.messages.some(message => message.id === input.id)
            ? { ...decision, messages: [input] } : { kind: 'reject' };
        }, { prepend: true });
        ctx.systemPrompt.section({ name: 'dsh-follow-feishu-private', order: 0, complete: true, interpolate: false,
          text: `${role}\n北京时间今天是 ${date}。` });
        configured = agent;
      },
    });
    const { agent } = handle;
    stop.throwIfAborted();
    if (configured !== agent || agent.ctx.tools.schemas(agent).length !== 0) throw new Error('Private agent isolation unavailable');
    // Pin a constant title so DSH does not submit the private text a second
    // time to its optional title model or derive a visible title from it.
    host.sessionTitle.rename(agent.session, '飞书私聊');
    return await runTurn(host, agent, input, stop);
  } finally {
    clearTimeout(timer);
    await handle?.dispose();
  }
}

function runTurn(host, agent, input, signal) {
  let turn, admitted = false, answer, detach;
  let abort;
  const result = new Promise((resolve, reject) => {
    abort = () => reject(signal.reason);
    detach = host.on('session/event', (session, event) => {
      if (session !== agent.session) return;
      const data = event.data;
      if (event.type === 'turn/start') {
        turn = data.turn; admitted = false; answer = undefined;
      } else if (event.type === 'user/message' && data.id === input.id) {
        admitted = true;
      } else if (data.turn === turn && event.type === 'assistant/message' && admitted && !data.interrupted) {
        answer = data.message.content.filter(block => block.type === 'text').map(block => block.text).join('').trim();
      } else if (data.turn === turn && event.type === 'turn/end') {
        if (!admitted || data.reason.kind !== 'completed' || !answer) reject(new Error('Private agent produced no completed reply'));
        else resolve(answer);
      }
    });
    signal.addEventListener('abort', abort, { once: true });
    signal.throwIfAborted();
    agent.followup(input);
  });
  return result.finally(() => {
    detach?.();
    signal.removeEventListener('abort', abort);
  });
}
