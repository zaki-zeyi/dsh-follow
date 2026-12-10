import { DEFAULT_MATERIAL_DIRECTORY } from './material-directory-names.mjs';
import { prdLibraryMergeRules } from './prd-prompt-blocks.mjs';

const transcriptFormat = '逐字稿正文严格使用以下格式：[加粗说话人] HH:MM:SS，下一行写该时段原话；说话人无法确认时写“[加粗说话人 N]”，听不清内容用【听不清】标记。';
const transcriptExample = `**吴泽艺（Zaki）** 00:18:20
哦，天禧 OS，是吧？
**主讲人** 00:18:34
对，好像主打知识库。`;
export const internalTranscriptFormat = `${transcriptFormat}示例：\n${transcriptExample}`;

export function internalMaterialPrompt({ source, requirements = '', directoryName = DEFAULT_MATERIAL_DIRECTORY }) {
  const sourceText = source || '资料来源';
  const extra = requirements.trim() || '无';
  return `如果【${sourceText}】是本地文件路径则将原始资料上传到飞书根目录【${directoryName}】的【原始资料】下。
帮我解析该【${sourceText}】，如果是视频资料需先根据音轨提取出录音资料再进行解析。如果是录音资料，根据录音生成【逐字稿】，并满足【${extra}】，最终生成【逐字稿】（标注原始资料链接）。保存到飞书根目录【${directoryName}】的【逐字稿】。根据【逐字稿】生成会议纪要并标注逐字稿和原始资料链接，上传到飞书根目录【${directoryName}】的【会议纪要】。
如果提及全量信息中的【调研公司】，则自动提取去重合并保存到飞书云盘【全量信息】对应的公司资料中。
${prdLibraryMergeRules}
【逐字稿规则】：已有逐字稿或文档则直接核对使用。校对修复逐字稿的asr错误，保留数字、限定条件、问答原始信息，身份无法确认标为未知，听不清处显示标记。
【逐字稿格式】：${transcriptFormat}
示例：“
${transcriptExample} ”`;
}
