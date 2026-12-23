import { WeChatReplies } from './wechat-replies.mjs';
import { runPrivateAgentTurn } from './private-agent-turn.mjs';
import { workbenchActionPrompt } from './im-workbench-actions.mjs';

const prompt = '你是 DSH 工作台的微信私聊助手。';

export function askWeChatAgent(host, text, { history, signal, date, route }) {
  return runPrivateAgentTurn(host, text, { channel: 'wechat', title: '微信私聊',
    prompt: date ? `你是 DSH 工作台的微信私聊助手。兼容模式的操作格式为 {"action":"workbench","operation":"操作名","args":{}}。\n${workbenchActionPrompt(date)}` : prompt, history, signal, route });
}

function inboundText(message) {
  if (!Array.isArray(message.item_list) || message.item_list.length > 16) return '';
  return message.item_list.filter(item => item?.type === 1 && typeof item.text_item?.text === 'string')
    .map(item => item.text_item.text.slice(0, 2000)).join('\n').slice(0, 2000).trim();
}

// One instance per QR-confirmed account connection. Neither messages nor
// recent dialogue are written to the workbench database or binding file.
export class WeChatChat {
  #seen = new Set();
  #pending = 0;
  #tail = Promise.resolve();
  #history = [];

  constructor(ask, reply, signal, recovery) {
    this.ask = ask;
    this.replies = new WeChatReplies(reply, signal, recovery);
    this.signal = signal;
  }

  receive(message, context) {
    if (!this.ask || this.signal.aborted || !context) return;
    const id = message.message_id ?? message.client_id;
    if (!['number', 'string'].includes(typeof id) || !String(id) || String(id).length > 128) return;
    const key = String(id);
    if (this.#seen.has(key)) return;
    this.#seen.add(key);
    if (this.#seen.size > 256) this.#seen.delete(this.#seen.values().next().value);
    const text = inboundText(message);
    if (!text || this.#pending >= 8) return;

    this.#pending++;
    this.#tail = this.#tail.then(async () => {
      if (this.signal.aborted) return;
      const resume = /^补发剩余(?:\s+(\d+))?$/.exec(text);
      if (resume) return this.replies.resume(context, resume[1]);
      let answer, source;
      try {
        answer = (await this.ask(text, { history: [...this.#history], signal: this.signal, messageId: key,
          onAnswer: (reference,original) => { source = {reference,original}; } })).trim();
      } catch { /* Don't send model or runtime diagnostics to the phone. */ }
      if (this.signal.aborted) return;
      const reply = answer || 'Agent 暂时没有回复，请稍后再试。';
      const sent = await this.replies.send(context,reply,source?.original === reply ? source.reference : undefined);
      if (sent && answer && !/确认\s*\d{6}/.test(text + '\n' + reply)) {
        this.#history = [...this.#history.slice(-2), { user: text, reply }];
      }
    }).catch(() => {}).finally(() => { this.#pending--; });
  }

  settle() { return this.#tail; }
}
