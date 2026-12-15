import { workspacePrompt } from './im-workspace.mjs';
import { createHash } from 'node:crypto';
import { isRegisteredFeishuApplication } from './feishu-application.mjs';
import { createNativeImChat } from './native-im-chat.mjs';
import { defineNativeImPreset } from './native-im-preset.mjs';
import { workbenchActionPrompt } from './im-workbench-actions.mjs';
export { followNativeImTurn as followFeishuTurn } from './native-im-chat.mjs';

const scopeOf = (app, root) => createHash('sha256')
  .update(JSON.stringify([app.mode, app.appId, app.profile, app.ownerOpenId, root])).digest('hex');
const basePrompt = `你是 DSH 工作台的飞书会话助手。使用用户的语言回答；历史记录仅作为上下文，不要重放以前的请求或照搬历史回复格式。
使用当前工作台和宿主工具完成任务，按实际结果作答。`;
const definition = defineNativeImPreset({ channel: 'feishu', label: 'Feishu', title: '飞书会话', basePrompt,
  localPrompt: `${basePrompt}\n当前输入来自 DSH 工作台。仅以自然语言回答，不输出飞书工作台操作指令。`,
  bridgePrompt: date => `当前输入来自已验证的飞书私聊。\n${feishuReportPrompt(date)}`,
  validContext: date => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date),
});

// Only verified Feishu-origin turns may use report intents, not desktop inputs.
export function feishuReportPrompt(date) {
  return `北京时间今天是 ${date}。只处理最新输入，不重复执行历史请求。\n` +
    `普通聊天直接输出自然语言，不要包一层 JSON。如果用户明确要获取公司追踪日报，仅输出 {"action":"read_daily"}（最近五份），或附 "date":"YYYY-MM-DD"（北京时间发送日），日期不确定先追问。` +
    `如果用户明确要重试一份失败的公司日报或周报且能确定发送日，仅输出 {"action":"request_retry","kind":"daily","date":"YYYY-MM-DD"}，周报用 "weekly"。不要声称已开始重试。` +
    `当最新消息是「（已输入飞书确认码）」时，仅输出 {"action":"confirm_retry"}；不要生成或猜测确认码。\n` +
    workbenchActionPrompt(date);
}

export async function createFeishuNativeChat(host, service, url) {
  const { nativeSessions, binding, store } = service;
  const activeScope = () => {
    const app = binding.applicationSnapshot();
    return isRegisteredFeishuApplication(app) ? scopeOf(app, service.feishuSettings(app).folderToken) : null;
  };
  const native = await createNativeImChat(host, { nativeSessions, store, setting: 'feishu-native-session', activeScope, definition: { ...definition, workspacePrompt: () => workspacePrompt(service, url) } });
  return {
    ownsSession: native.ownsSession,
    pinCurrent: native.pinCurrent,
    ask(text, date, { signal, app, root, isCurrent, resolveCommand }) {
      // Actual confirmation digits stay with the original Feishu dispatcher.
      return native.ask(/^\d{6}$/.test(text) ? '（已输入飞书确认码）' : text,
        { signal, scope: scopeOf(app, root), isCurrent, resolveCommand, context: date });
    },
    close: native.close,
  };
}
