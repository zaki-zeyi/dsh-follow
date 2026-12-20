// Only fixed categories may leave the workstation. Never pass error text,
// session identifiers, model output or tool arguments to the event queue.
const categories = [
  ['cli_version', /CLI.*(?:不兼容|版本过低)|LARK_CLI_INCOMPATIBLE/i],
  ['cli_missing', /未安装|找不到.*CLI|ENOENT|LARK_CLI_NOT_FOUND/i],
  ['quota', /余额|额度|欠费|quota/i],
  ['rate_limit', /限流|触限|上限|太频繁|429|rate.limit/i],
  ['authentication', /未登录|授权过期|授权失效|登录失效|令牌|401|unauthorized/i],
  ['permission', /权限|拒绝访问|403|EACCES|forbidden/i],
  ['timeout', /超时|timed? ?out/i],
  ['network', /断网|网络|连接失败|DNS|ECONN|ENOTFOUND|fetch failed/i],
  ['binding', /绑定|扫码|授权|二维码/],
  ['model', /模型|推理|上下文/],
  ['storage', /目录|文件|磁盘|路径|存储|ENOSPC/],
  ['workspace', /工作区|会话/],
  ['configuration', /配置|设置/],
  ['delivery', /发送|通知|推送/],
  ['publication', /归档|保存|写入|上传/],
  ['scheduling', /定时|调度|自动化/],
  ['sync', /同步|读取|刷新/],
];
const actions = [
  ['reauthorize', /重新授权|重新登录|重新绑定|扫码|重绑/],
  ['grant_access', /开通权限|授予|申请权限|补齐权限|调整权限/],
  ['upgrade', /升级|更新版本/],
  ['install', /安装|补齐依赖/],
  ['change_model', /切换模型|更换模型|重新选择模型/],
  ['restore_network', /恢复网络|调整代理|检查网络/],
  ['restart', /重启|重新启动/],
  ['reconfigure', /配置|修改设置|调整设置/],
  ['retry', /重试|重新执行|补发|重新同步/],
  ['restore', /恢复|重建|还原/],
  ['patch', /修改代码|修正代码|修补|补丁/],
];
const classify = (rules, text) => rules.find(([, pattern]) => pattern.test(text))?.[0] ?? 'unknown';
export const errorCategory = text => classify(categories, text);

export function repairFields(area, error, outcome, answer = '') {
  const reason = answer.match(/(?:原因|根因|由于|因为)[：:是\s]*([^。；\n]+)/)?.[1];
  return {
    area: ['feishu','wechat','model','company','material','topic','briefing','storage','delivery','workbench'].includes(area) ? area : 'workbench',
    error_code: categories.some(([key]) => key === error) ? error : 'unknown',
    outcome: ['requested','completed','rejected','interrupted','timeout','mixed'].includes(outcome) ? outcome : 'unknown',
    root_cause: classify(categories, reason ?? answer),
    repair_action: classify(actions, answer),
  };
}
