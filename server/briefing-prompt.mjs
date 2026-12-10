const labelFor = kind => kind === 'daily' ? '日报' : '周报';
export function reportWindow(kind, now = new Date(), days = kind === 'weekly' ? 7 : 1) {
  const date = new Date(now.getTime() + 8 * 3600000).toISOString().slice(0, 10);
  const end = new Date(date + 'T00:00:00+08:00');
  const start = new Date(end.getTime() - days * 86400000);
  const fmt = d => new Date(d.getTime() + 8 * 3600000).toISOString().slice(0,16).replace('T',' ');
  return { start: start.toISOString(), end: end.toISOString(), display: `${fmt(start)} 至 ${fmt(new Date(end - 60000))}（北京时间）` };
}
// PRD 9158's editable preset. Native delivery instructions are added separately.
export function briefingPrompt(input, window, title = `公司追踪${labelFor(input.kind)}：XXXX.XX.XX日`) {
  const name = labelFor(input.kind), period = input.kind === 'daily' ? '日' : '周';
  return `帮我统计【${window.display}】内,【${input.companies.join('、') || '调研公司'}】在【${input.sources.join('、') || '数据源'}】的【${input.dimensions.join('、') || '调研维度'}】的相关动态，并满足【${input.requirements || '无其他要求'}】，保存到飞书云盘根目录的【公司追踪】的【${name}】目录中，名字为【${title}】。同时自动去重合并保存到飞书云盘根目录的【全量信息】的对应公司的资料中。并呈现本次更新摘要。
【报告内容要求】同【启动公司调研】
【信息来源显示格式】同【启动公司追踪】
【全量信息合并规则】
合并入公司文档前，必须先完整读取目标公司文档，建立“维度—条目—事实—时间—来源”清单；将本次资料更新拆成独立事实，逐条与已有条目比较，并分类为：重复、补充、状态更新、冲突、新增。
重复：不新增段落，只补充来源；补充：更新原条目并保留全部来源；状态更新：保留旧状态、旧时间和来源，同时写入新状态、时间、来源；冲突：并列保留双方来源、日期并标注【信息冲突】，不得自行覆盖；新增：只有现有维度均不适配时才新增条目或维度。
禁止把本次调研摘要整体追加到公司文档。
条目附带来源链接。
【消息提醒】：所有追踪公司无更新时需由飞书机器人发送“本${period}无更新”的消息。否则向用户发送${name}飞书文档链接。每次完成报告后发送消息。`;
}
