// Verbatim reusable sections from the PRD. Only built-in prompts use these;
// stored prompts and task snapshots are not expanded on read.
export const prdReportRequirements = `【报告内容要求】条目清晰，条目按照逻辑分类和分段，重点突出，只呈现结果不包含思考过程。
【信息来源显示格式】：来源为链接，链接条目名字：来源名字-日期，如：投中网-20250304`;

export const prdLibraryMergeRules = `【全量信息合并规则】
合并入公司文档前，必须先完整读取目标公司文档，建立“维度—条目—事实—时间—来源”清单；将本次资料更新拆成独立事实，逐条与已有条目比较，并分类为：重复、补充、状态更新、冲突、新增。
重复：不新增段落，只补充来源；补充：更新原条目并保留全部来源；状态更新：保留旧状态、旧时间和来源，同时写入新状态、时间、来源；冲突：并列保留双方来源、日期并标注【信息冲突】，不得自行覆盖；新增：只有现有维度均不适配时才新增条目或维度。
禁止把本次调研摘要整体追加到公司文档。
条目附带来源链接。`;
