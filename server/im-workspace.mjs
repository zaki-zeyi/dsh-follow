import { cliFor } from './feishu-application.mjs';

// DSH records a new system message whenever the section changes. Keep live
// lists, publication links and schedules behind their query interfaces.
export function workspacePrompt(service, url) {
  const app = service.binding.applicationSnapshot();
  return `当前工作台的数据来自绑定的飞书目录。工作台查询接口包括 list_tracking（追踪列表）、get_schedule（计划详情）、list_reports（报告）、list_tasks（任务）、list_options（可选项）。
本地工作台 ${url} 的查询接口为 GET /api/topics、/api/briefings、/api/industry/library、/api/analysis/reports、/api/internal-materials、/api/briefings/schedule?kind=daily 或 weekly。
飞书文档读取接口为 ${cliFor(app)} docs +fetch --doc <原链接> --detail full --as user，局部修改接口为同一配置的 docs +update --doc <原链接> --revision-id <版本> --as user。`;
}
