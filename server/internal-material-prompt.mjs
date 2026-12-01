import { libraryMergeRules } from './library-merge-prompt.mjs';
import { DEFAULT_MATERIAL_DIRECTORY } from './material-directory-names.mjs';
// Shared by the form and server; no runtime dependencies.
export const internalTranscriptFormat = '逐字稿正文严格使用以下格式：[加粗说话人] HH:MM:SS，下一行写该时段原话；说话人无法确认时写“[加粗说话人 N]”，听不清内容用【听不清】标记。示例：\n**吴泽艺（Zaki）** 00:18:20\n哦，天禧 OS，是吧？\n**主讲人** 00:18:34\n对，好像主打知识库。';

export function internalMaterialPrompt({ source, requirements = '', directoryName = DEFAULT_MATERIAL_DIRECTORY }) {
  return `如果【${source || '资料来源'}】是本地文件，将原始资料上传到飞书根目录【${directoryName}】的【原始资料】下。解析视频时先提取音轨；录音根据【时间】【说话人】【话语】生成逐字稿并校对ASR错误，保留数字、限定条件、问答和原始信息，身份无法确认标为未知，听不清处显式标记。${internalTranscriptFormat} 已有逐字稿或文档则直接核对使用。满足【${requirements || '无'}】，逐字稿标注原始资料链接并保存到【${directoryName}】的【逐字稿】。根据逐字稿生成会议纪要，标注逐字稿和原始资料链接，保存到【${directoryName}】的【会议纪要】。如提及配置中的调研公司，提取去重并合并保存到【全量信息库】对应公司文档。${libraryMergeRules}`;
}
