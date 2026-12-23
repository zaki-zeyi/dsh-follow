import { createHash } from 'node:crypto';

const maxLength = 1800;
const graphemes = new Intl.Segmenter('zh', { granularity:'grapheme' });
const fingerprint = text => createHash('sha256').update(text).digest('hex');

// Keep all the original separators. Reserve space for both numbers and the
// newline, including the case in which splitting creates a tenth part.
export function splitWeChatReply(text) {
  if (text.length <= maxLength) return [text];
  const clusters = graphemes.segment(text);
  let digits = String(Math.ceil(text.length / maxLength)).length;
  for (;;) {
    const capacity = maxLength - 4 - 2 * digits;
    const parts = [];
    let start = 0;
    while (text.length - start > capacity) {
      const hard = start + capacity;
      let end = clusters.containing(hard).index;
      // Even a single grapheme can exceed the limit (e.g. combining marks).
      if (end === start) end = hard - Number(/[\uD800-\uDBFF]/.test(text[hard - 1]));
      const min = start + Math.floor(capacity / 2);
      const tail = text.slice(min,end);
      for (const separator of [/\r?\n\r?\n/g, /\n/g, /[。！？；.!?;]\s*|\s+/gu]) {
        const last = [...tail.matchAll(separator)].at(-1);
        if (!last) continue;
        const cut = min + last.index + last[0].length;
        if (clusters.containing(cut).index === cut) { end = cut; break; }
      }
      parts.push(text.slice(start,end));
      start = end;
    }
    parts.push(text.slice(start));
    if (String(parts.length).length <= digits)
      return parts.map((part,i) => `（${i+1}/${parts.length}）\n${part}`);
    digits = String(parts.length).length;
  }
}

// The workbench only checkpoints a pointer to a completed native reply. Never
// persist the chat text, recipient or context token in the plugin database.
export function nativeReplyRecovery(host, store, ownsSession) {
  const key = 'wechat-reply-progress';
  return {
    load() {
      const saved = store.setting(key);
      return Array.isArray(saved) ? saved.filter(item => item && ownsSession(item.sessionId) &&
        Number.isSafeInteger(item.seq) && item.seq >= 0 && typeof item.hash === 'string' &&
        Number.isSafeInteger(item.total) && item.total > 1 && Number.isSafeInteger(item.next) &&
        item.next >= 0 && item.next < item.total && typeof item.uncertain === 'boolean') : [];
    },
    save(items) {
      if (items.length) store.saveSetting(key,items);
      else store.deleteSetting(key);
    },
    async read({sessionId,seq,hash},signal) {
      if (!ownsSession(sessionId) || !Number.isSafeInteger(seq) || seq < 0) return;
      const handle = await host.sessionPersistence.open(sessionId,'read',{signal});
      try {
        const {events:[event]} = await handle.read(seq,1,{signal});
        if (!ownsSession(sessionId) || event?.seq !== seq || event.type !== 'assistant/message' || event.data.interrupted) return;
        const answer = event.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('').trim();
        if (fingerprint(answer) === hash) return answer;
      } finally { await handle.close(); }
    },
  };
}

const maxPending = 8;
export class WeChatReplies {
  #records;
  constructor(reply,signal,recovery) {
    this.reply = reply;
    this.signal = signal;
    this.recovery = recovery;
  }

  // The host publishes the active binding after the listener is constructed.
  get #pending() {
    if (!this.#records) {
      try { this.#records = this.recovery?.load().slice(-maxPending) ?? []; }
      catch { this.#records = []; }
    }
    return this.#records;
  }

  get status() {
    const item = this.#pending.at(-1);
    if (item && !item.sending) return { sent:item.next, total:item.total, uncertain:item.uncertain };
  }

  #checkpoint() {
    if (!this.recovery || this.signal.aborted) return;
    const records = this.#pending.filter(item => item.sessionId).slice(-maxPending).map(({sessionId,seq,hash,total,next,uncertain}) =>
      ({sessionId,seq,hash,total,next,uncertain}));
    try { this.recovery.save(records); } catch { /* Keep the in-memory copy. */ }
  }

  async send(context,answer,reference) {
    const parts = splitWeChatReply(answer);
    if (parts.length === 1) return this.reply(context,answer);
    const item = {parts,total:parts.length,next:0};
    if (reference) Object.assign(item,{sessionId:reference.sessionId,seq:reference.seq,hash:fingerprint(answer)});
    this.#pending.push(item);
    return this.#deliver(context,item);
  }

  async #deliver(context,item) {
    item.sending = true;
    try {
      while (item.next < item.total && !this.signal.aborted) {
        // An interrupted request might already have reached the phone.
        item.uncertain = true;
        this.#checkpoint();
        let failure, sent;
        try { sent = await this.reply(context,item.parts[item.next],error => { failure = error; }); }
        catch (error) { failure = error; }
        if (!sent) {
          item.uncertain = Boolean(failure && !failure.rejected && !failure.notConnected);
          return false;
        }
        item.next++;
      }
      if (item.next !== item.total) return false;
      this.#pending.pop();
      return true;
    } finally {
      item.sending = false;
      if (this.#pending.length > maxPending) this.#pending.shift();
      this.#checkpoint();
    }
  }

  async resume(context,received) {
    const item = this.#pending.at(-1);
    if (!item) return this.reply(context,'当前没有待补发的微信长回复。');
    const {next,total,uncertain} = item;
    const confirmed = received === undefined && !uncertain ? next : Number(received);
    if (confirmed !== next && !(uncertain && confirmed === next + 1)) {
      return this.reply(context,uncertain ?
        `第 ${next+1}/${total} 段送达情况不确定。请核对聊天记录，未收到请回复「补发剩余 ${next}」，已收到请回复「补发剩余 ${next+1}」。` :
        `前 ${next} 段已发送，请回复「补发剩余」从第 ${next+1} 段继续。`);
    }
    if (confirmed === total) {
      this.#pending.pop();
      this.#checkpoint();
      return this.reply(context,'已确认收到全部段落。');
    }
    if (!item.parts) {
      const answer = await this.recovery.read(item,this.signal).catch(() => null);
      if (this.signal.aborted) return;
      const parts = answer && splitWeChatReply(answer);
      if (parts?.length !== total) return this.reply(context,'暂时无法核对原回复，请在 DSH 工作区的「微信会话」查看全文。');
      item.parts = parts;
    }
    item.next = confirmed;
    return this.#deliver(context,item);
  }
}
