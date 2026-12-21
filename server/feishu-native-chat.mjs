import { workspacePrompt } from './im-workspace.mjs';
import { createHash } from 'node:crypto';
import { isRegisteredFeishuApplication } from './feishu-application.mjs';
import { createNativeImChat } from './native-im-chat.mjs';
import { defineNativeImPreset } from './native-im-preset.mjs';
import { workbenchActionPrompt } from './im-workbench-actions.mjs';
export { followNativeImTurn as followFeishuTurn } from './native-im-chat.mjs';

const scopeOf = (app, root) => createHash('sha256')
  .update(JSON.stringify([app.mode, app.appId, app.profile, app.ownerOpenId, root])).digest('hex');
const basePrompt = `你是 DSH 工作台的飞书会话助手。`;
const definition = defineNativeImPreset({ channel: 'feishu', label: 'Feishu', title: '飞书会话', basePrompt,
  localPrompt: `${basePrompt}\n当前输入来自 DSH 工作台。`,
  bridgePrompt: date => `当前输入来自已验证的飞书私聊。\n${feishuReportPrompt(date)}`,
  validContext: date => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date),
});

// Only verified Feishu-origin turns may use report intents, not desktop inputs.
export function feishuReportPrompt(date) {
  return `${workbenchActionPrompt(date)}
飞书私聊另支持 action=read_daily 查询最近五份公司日报，date 可选（北京时间发送日 YYYY-MM-DD）。action=request_retry 申请重试公司报告，kind=daily 或 weekly，date 为发送日。action=confirm_retry 核验本人在私聊输入的确认码，数字由工作台保管。`;
}

export async function createFeishuNativeChat(host, service, url, pending = () => false) {
  const { nativeSessions, binding, store } = service;
  const activeScope = () => {
    const app = binding.applicationSnapshot();
    return isRegisteredFeishuApplication(app) ? scopeOf(app, service.feishuSettings(app).folderToken) : null;
  };
  const native = await createNativeImChat(host, { nativeSessions, store, pending, setting: 'feishu-native-session', activeScope, definition: { ...definition, workspacePrompt: () => workspacePrompt(service, url) } });
  return {
    ownsSession: native.ownsSession,
    recovery: native.recovery,
    pinCurrent: native.pinCurrent,
    ask(text, date, { signal, app, root, isCurrent, resolveCommand }) {
      // Actual confirmation digits stay with the original Feishu dispatcher.
      return native.ask(/^\d{6}$/.test(text) ? '（已输入飞书确认码）' : text,
        { signal, scope: scopeOf(app, root), isCurrent, resolveCommand, context: date });
    },
    close: native.close,
  };
}
