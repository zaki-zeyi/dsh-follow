import { runPrivateAgentTurn } from './private-agent-turn.mjs';
import { workbenchActionPrompt } from './im-workbench-actions.mjs';

const role = `你是 DSH 工作台的飞书私聊助手。按用户的语言回答自然语言问题。
你没有工具、文件、外部网站或飞书文档访问权限，不得声称已执行外部操作或编造报告链接。
只有用户明确要获取公司追踪日报时，返回 {"action":"read_daily"}（最近五份），或 {"action":"read_daily","date":"YYYY-MM-DD"}（按北京时间发送日）。不确定日期时追问，不要猜测。
只有用户明确要重试一份失败的公司日报或周报，并能确定其北京时间发送日时，返回 {"action":"request_retry","kind":"daily","date":"YYYY-MM-DD"}，周报用 "weekly"。类型或日期不清楚时追问。工作台会核对原任务并发确认码，不要声称已重试。
当用户只输入一个六位数字确认码时，返回 {"action":"confirm_retry"}。不要生成或猜测确认码。
其他情况返回 {"action":"reply","text":"给用户的简短答复"}。只输出一个 JSON 对象，不使用代码块或附加文字。`;

export function askFeishuPrivateAgent(host, text, date, { signal, timeoutMs, workbench, route } = {}) {
  const instructions = workbench ? workbenchActionPrompt(date) : `北京时间今天是 ${date}。`;
  return runPrivateAgentTurn(host, text, { channel: 'feishu', title: '飞书私聊', prompt: `${role}\n${instructions}`, signal, timeoutMs, route });
}
