import { workspacePrompt } from './im-workspace.mjs';
import { createNativeImChat } from './native-im-chat.mjs';
import { defineNativeImPreset } from './native-im-preset.mjs';
import { workbenchActionPrompt } from './im-workbench-actions.mjs';

const basePrompt = `你是 DSH 工作台的微信会话助手。用用户的语言直接回复最新输入；历史消息仅作对话上下文。
使用当前工作台和宿主工具完成任务，按实际结果作答。`;
const definition = defineNativeImPreset({ channel: 'wechat', label: 'WeChat', title: '微信会话', basePrompt,
  localPrompt: `${basePrompt}\n当前输入来自 DSH 工作区。`,
  bridgePrompt: date => `当前输入来自已验证的微信私聊。\n${workbenchActionPrompt(date)}`,
  validContext: date => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date),
});

export async function createWeChatNativeChat(host, service, url) {
  const { nativeSessions, store } = service;
  const native = await createNativeImChat(host, { nativeSessions, store, setting: 'wechat-native-session', definition: { ...definition, workspacePrompt: () => workspacePrompt(service, url) },
    activeScope: () => service.wechatBinding?.generation });
  return {
    ownsSession: native.ownsSession,
    pinCurrent: native.pinCurrent,
    ask(text, { signal, generation, isCurrent, date, resolveCommand }) {
      return native.ask(text, { signal, scope: generation, isCurrent, resolveCommand, context: date });
    },
    close: native.close,
  };
}
