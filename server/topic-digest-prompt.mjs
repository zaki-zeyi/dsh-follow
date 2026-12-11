import { prdReportRequirements } from './prd-prompt-blocks.mjs';

// Keep the PRD default verbatim when there are no additional requirements.
export const defaultDigestPrompt = `聚合所有日报的摘要生成汇总日报，发布飞书文档到【存储位置】，并发送到飞书消息。
${prdReportRequirements}
「报告格式：
【总摘要（一级标题）】：一两句话总结所有主题。
【主题1: XXX（一级标题）】：一句话总结。
XXX主题具体摘要内容
【主题原文链接】
」`;
export function digestPromptForRequirements(requirements) {
  const extra = requirements.trim();
  return extra ? `${defaultDigestPrompt}\n\n【其他要求】\n${extra}` : defaultDigestPrompt;
}
