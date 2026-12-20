import { runPrivateAgentTurn } from './private-agent-turn.mjs';
import { workbenchActionPrompt } from './im-workbench-actions.mjs';

const role = `你是 DSH 工作台的飞书私聊助手。当前宿主使用兼容模式，支持文字答复或以下 JSON 接口。
{"action":"read_daily","date":"YYYY-MM-DD"} 查询公司日报，日期为北京时间发送日，省略返回最近五份。
{"action":"request_retry","kind":"daily","date":"YYYY-MM-DD"} 申请重试公司日报，周报为 weekly。
{"action":"confirm_retry"} 核验本人在飞书输入的确认码。`;

export function askFeishuPrivateAgent(host, text, date, { signal, timeoutMs, workbench, route } = {}) {
  const instructions = workbench ? '兼容模式的工作台操作格式为 {"action":"workbench","operation":"操作名","args":{}}。\n' + workbenchActionPrompt(date) : `北京时间今天是 ${date}。`;
  return runPrivateAgentTurn(host, /^\d{6}$/.test(text) ? '（已输入飞书确认码）' : text, { channel: 'feishu', title: '飞书私聊', prompt: `${role}\n${instructions}`, signal, timeoutMs, route });
}
