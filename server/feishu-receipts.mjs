import { canonicalDocumentUrl } from './document-deletion-state.mjs';

// Only read the bot's own direct chat. Resolve it from an acknowledged send
// for this exact app + recipient, never from a title, search hit or user input.
export class FeishuReceipts {
  chats = new Map();

  remember(row, chatId) {
    if (row?.status !== 'sent' || !row.appId || !row.recipient || !row.messageId) return;
    const key = JSON.stringify([row.appId,row.recipient]);
    const old = this.chats.get(key);
    if (!old || row.sentAt > old.sentAt || chatId) {
      this.chats.set(key, { messageId:row.messageId, sentAt:row.sentAt, chatId:chatId || old?.chatId });
    }
  }

  async find(binding, application, row, links, now) {
    const anchor = this.chats.get(JSON.stringify([row.appId,row.recipient]));
    const start = Date.parse(row.attemptedAt);
    if (!anchor || !links.length || !Number.isFinite(start) || now < start) return;
    const own = m => m?.sender?.sender_type === 'app' && m.sender.id === row.appId;
    const read = async args => {
      const result = await binding.json(['im',...args,'--as','bot','--no-reactions'], application,
        { timeout:30_000, maxBuffer:2 * 1024 * 1024 });
      if (result?.ok !== true || !Array.isArray(result.data?.messages)) throw new Error('History unavailable');
      return result.data;
    };
    if (!anchor.chatId) {
      const data = await read(['+messages-mget','--message-ids',anchor.messageId]);
      const m = data.messages.find(m => m.message_id === anchor.messageId && own(m));
      if (!m?.chat_id) return;
      anchor.chatId = m.chat_id;
    }
    // A failed, incomplete or truncated read is never proof of non-delivery.
    const iso = ms => new Date(ms).toISOString().replace(/\.\d{3}Z$/, '+00:00');
    const data = await read(['+chat-messages-list','--chat-id',anchor.chatId,
      '--start',iso(start - 60_000),'--end',iso(now),'--page-size','50','--page-all','--page-limit','4']);
    let partial = false;
    for (const msg of data.messages) {
      if (msg.chat_id !== anchor.chatId || !own(msg) || msg.deleted || msg.msg_type !== 'text') continue;
      if (typeof msg.content !== 'string' || !msg.message_id) return;
      const urls = (msg.content.match(/https:\/\/[^\s<>"\]]+/g) ?? []).map(canonicalDocumentUrl);
      const matched = links.filter(link => urls.includes(canonicalDocumentUrl(link)));
      if (matched.length === links.length) return msg.message_id;
      if (matched.length) partial = true;
    }
    if (!partial && data.has_more === false && !data.page_token && data.messages.length < 200 &&
        (data.total == null || data.total === data.messages.length) &&
        data.messages.every(m => m.chat_id === anchor.chatId && m.sender?.id && !m.deleted)) return false;
  }
}
