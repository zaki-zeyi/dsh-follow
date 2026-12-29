import { nativeReplyRecovery } from './wechat-replies.mjs';
import { workspacePrompt } from './im-workspace.mjs';
import { createNativeImChat } from './native-im-chat.mjs';
import { defineNativeImChannel } from './native-im-preset.mjs';
import { workbenchActionPrompt } from './im-workbench-actions.mjs';

const basePrompt = `你是 DSH 工作台的微信会话助手。`;
const definition = defineNativeImChannel({ channel: 'wechat', label: 'WeChat', title: '微信会话', basePrompt,
  localPrompt: `${basePrompt}\n当前输入来自 DSH 工作区。`,
  bridgePrompt: date => `当前输入来自已验证的微信私聊。\n${workbenchActionPrompt(date)}`,
  validContext: date => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date),
});

export async function createWeChatNativeChat(host, service, url, init) {
  const { nativeSessions, store } = service;
  const native = await createNativeImChat(host, { nativeSessions, store, setting: 'wechat-native-session', definition: { ...definition, init, workspacePrompt: () => workspacePrompt(service, url) },
    activeScope: () => service.wechatBinding?.generation });
  return {
    degraded:native.degraded, ownsSession: native.ownsSession,
    replyRecovery: nativeReplyRecovery(host,store,native.ownsReplySource),
    pinCurrent: native.pinCurrent,
    ask(text, { signal, generation, isCurrent, date, resolveCommand, onAnswer }) {
      return native.ask(text, { signal, scope: generation, isCurrent, resolveCommand, onAnswer, context: date });
    },
    close: native.close,
  };
}
