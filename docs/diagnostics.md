# 从错误记录定位到修复验证

## 从哪里开始

1. 打开 [PostHog Activity](https://us.posthog.com/project/816722/activity/events)，筛选 `error_summary`。先看 P0、P1，再按 `fingerprint` 聚合同类错误。展开一条记录，保存其发生时间、`plugin_version`、`trace_id`、`stage`、`code` 与 `stack_trace`。
2. 清除事件名筛选，保留 `trace_id` 过滤，按时间排序。检查 `breadcrumbs` 的动作和相对毫秒数、`retry_count`、`error_recovered` 与 `reply_fallback`。程序异常另有 `$exception`，不要在计数时加两次。
3. 查当时版本对应的代码。以下用 v0.13.137 和示例行号演示，实际请替换为事件中的版本、文件名和行号。

```sh
git show v0.13.137:server/feishu-private-reports.mjs | nl -ba | sed -n '130,190p'
```

4. 用相同版本、操作系统和触发条件复现。先用模拟的超时、权限拒绝或无效回执写一条能失败的测试，修好后再跑相邻流程、完整测试及双平台验收。不要把客户正文、凭证或完整数据库带进测试。
5. 发布后按新旧版本比较相同模块的失败任务次数与完成任务次数，并单独跟踪相同错误码。指纹含源码行号，修改代码后指纹可能改变。没有使用量时不要把没有报错解释为已修复。

## 飞书私聊示例

| 证据 | 优先检查 |
| --- | --- |
| `IM_VERIFY_FAILED` | 绑定状态和身份校验 |
| `AI_TIMEOUT` 后有 `reply_fallback` | 主模型等待超时，兜底发送已确认。检查 `native-im-chat.mjs` 或 `private-agent-turn.mjs` |
| `IM_PARSE_FAILED` | 结构化指令格式和解析器 |
| `IM_COMMAND_FAILED` | 工作台确认或指令执行 |
| `RATE_LIMIT` 且阶段为 `send` | 先检查请求频率、限流策略及幂等重试。限流可能优先归类为 `RATE_LIMIT`，请同时按阶段 `send` 检索 |
| `IM_SEND_UNCONFIRMED` | 检查飞书回执格式，先确认是否已送达，避免重复发送 |

旧版 `PRIVATE_REPLY_FAILED` 没有足够字段还原具体原因。没有堆栈时从模块、阶段和上面的调用入口排查。`UNCLEAN_EXIT` 表示未观察到正常关闭，不能单独证明崩溃。数据库尚未打开或磁盘已满时有可能无法记录错误。

## 本地核对

在出现问题的设备上只读查询 `DSH_HOME/industry-research/research.sqlite`，默认目录为 `~/.dsh/industry-research`。自定义数据目录优先。将示例中的 UUID 换成事件的 `trace_id`。用户只需提供这次操作的脱敏结果，不要提供整个数据库。

```sql
SELECT datetime(at/1000,'unixepoch','+8 hours') AS beijing_time, body
FROM diagnostic_log
WHERE trace='00000000-0000-0000-0000-000000000000'
ORDER BY seq;
```

本地逐条记录，云端首条即时、同指纹后续合并，P3 整个窗口合并。合并行仅代表一条样本的追踪编号，统计发生次数使用 `sum(coalesce(properties.occurrences,1))`。无法按合并行还原窗口内每次操作。

## 指标口径

[打开 PostHog 活跃实例统计](https://us.posthog.com/project/816722/activity/events#q=%7B%22kind%22%3A%22DataTableNode%22%2C%22full%22%3Atrue%2C%22source%22%3A%7B%22kind%22%3A%22HogQLQuery%22%2C%22query%22%3A%22SELECT%20toDate%28toTimeZone%28timestamp%2C%20%27Asia%2FShanghai%27%29%29%20AS%20beijing_day%2C%20uniqExact%28distinct_id%29%20AS%20active_installations%20FROM%20events%20WHERE%20event%20%3D%20%27active_day%27%20AND%20timestamp%20%3E%3D%20toStartOfDay%28toTimeZone%28now%28%29%2C%20%27Asia%2FShanghai%27%29%29%20-%20INTERVAL%206%20DAY%20AND%20%28properties.deployment_environment%20IS%20NULL%20OR%20properties.deployment_environment%20%3D%20%27production%27%29%20AND%20timestamp%20%3E%3D%20toDateTime%28multiIf%28%20properties.plugin_version%20%3D%20%270.13.198%27%2C%201797863630%2C%20properties.plugin_version%20%3D%20%270.13.197%27%2C%201797862022%2C%20properties.plugin_version%20%3D%20%270.13.196%27%2C%201797853427%2C%20properties.plugin_version%20%3D%20%270.13.195%27%2C%201797840319%2C%20properties.plugin_version%20%3D%20%270.13.194%27%2C%201797831870%2C%20properties.plugin_version%20%3D%20%270.13.193%27%2C%201797828947%2C%20properties.plugin_version%20%3D%20%270.13.192%27%2C%201797788903%2C%20properties.plugin_version%20%3D%20%270.13.191%27%2C%201797787025%2C%20properties.plugin_version%20%3D%20%270.13.190%27%2C%201797783575%2C%20properties.plugin_version%20%3D%20%270.13.189%27%2C%201797776962%2C%20properties.plugin_version%20%3D%20%270.13.187%27%2C%201797775223%2C%20properties.plugin_version%20%3D%20%270.13.186%27%2C%201797771488%2C%20properties.plugin_version%20%3D%20%270.13.185%27%2C%201797769805%2C%20properties.plugin_version%20%3D%20%270.13.184%27%2C%201797761139%2C%20properties.plugin_version%20%3D%20%270.13.183%27%2C%201797752577%2C%20properties.plugin_version%20%3D%20%270.13.182%27%2C%201797699565%2C%20properties.plugin_version%20%3D%20%270.13.181%27%2C%201797665285%2C%20properties.plugin_version%20%3D%20%270.13.180%27%2C%201797612137%2C%20properties.plugin_version%20%3D%20%270.13.179%27%2C%201797606069%2C%20properties.plugin_version%20%3D%20%270.13.178%27%2C%201797604035%2C%20properties.plugin_version%20%3D%20%270.13.177%27%2C%201797581752%2C%20properties.plugin_version%20%3D%20%270.13.176%27%2C%201797578330%2C%20properties.plugin_version%20%3D%20%270.13.174%27%2C%201797573166%2C%20properties.plugin_version%20%3D%20%270.13.172%27%2C%201797568880%2C%20properties.plugin_version%20%3D%20%270.13.171%27%2C%201797533095%2C%20properties.plugin_version%20%3D%20%270.13.170%27%2C%201797524641%2C%20properties.plugin_version%20%3D%20%270.13.169%27%2C%201797517730%2C%20properties.plugin_version%20%3D%20%270.13.168%27%2C%201797515781%2C%20properties.plugin_version%20%3D%20%270.13.167%27%2C%201797448428%2C%20properties.plugin_version%20%3D%20%270.13.166%27%2C%201797440889%2C%20properties.plugin_version%20%3D%20%270.13.165%27%2C%201797421674%2C%20properties.plugin_version%20%3D%20%270.13.164%27%2C%201797419445%2C%20properties.plugin_version%20%3D%20%270.13.163%27%2C%201797413450%2C%20properties.plugin_version%20%3D%20%270.13.160%27%2C%201797407496%2C%20properties.plugin_version%20%3D%20%270.13.159%27%2C%201797399370%2C%20properties.plugin_version%20%3D%20%270.13.158%27%2C%201797396356%2C%20properties.plugin_version%20%3D%20%270.13.157%27%2C%201797391487%2C%20properties.plugin_version%20%3D%20%270.13.156%27%2C%201797356565%2C%20properties.plugin_version%20%3D%20%270.13.153%27%2C%201797352139%2C%20properties.plugin_version%20%3D%20%270.13.152%27%2C%201797348394%2C%20properties.plugin_version%20%3D%20%270.13.151%27%2C%201797345799%2C%20properties.plugin_version%20%3D%20%270.13.150%27%2C%201797342680%2C%20properties.plugin_version%20%3D%20%270.13.148%27%2C%201797339022%2C%20properties.plugin_version%20%3D%20%270.13.147%27%2C%201797336283%2C%20properties.plugin_version%20%3D%20%270.13.146%27%2C%201797332558%2C%20properties.plugin_version%20%3D%20%270.13.144%27%2C%201797325920%2C%20properties.plugin_version%20%3D%20%270.13.143%27%2C%201797324454%2C%20properties.plugin_version%20%3D%20%270.13.142%27%2C%201797323031%2C%20properties.plugin_version%20%3D%20%270.13.141%27%2C%201797313781%2C%20properties.plugin_version%20%3D%20%270.13.140%27%2C%201797309104%2C%20properties.plugin_version%20%3D%20%270.13.139%27%2C%201797307498%2C%20properties.plugin_version%20%3D%20%270.13.137%27%2C%201797305582%2C%20properties.plugin_version%20%3D%20%270.13.135%27%2C%201797271899%2C%20properties.plugin_version%20%3D%20%270.13.134%27%2C%201797266497%2C%20properties.plugin_version%20%3D%20%270.13.133%27%2C%201797261991%2C%200%29%2C%20%27UTC%27%29%20GROUP%20BY%20beijing_day%20ORDER%20BY%20beijing_day%20DESC%22%7D%7D)，也可在 SQL 编辑器运行 [active-days.sql](active-days.sql)。

- `active_day` 按北京时间每天去重。按日、周、月去重配置 ID。`service_day` 表示当天首次计划任务交付报告，不代表用户已阅读。
- `plugin_loaded` 是配置启用，`plugin_updated` 表示观察到版本变化。从 v0.13.179 起，已交付且有资料缺口的报告也计入 task_completed 成功、首次归档和计划交付。首次归档以 `first_report_saved` 为准。版本分布以统计期内配置最后一次可见版本为准。
- `feature_used` 统计成功受理的手动操作或有效私聊。`task_completed` 以任务尝试为单位，`result` 分为 success、failed、interrupted。成功率用成功数除以完成尝试数。模块、平台、版本的任务失败率只使用 `task_completed` 作为分母和分子。
- `error_summary` 覆盖业务故障和程序异常。P0 为运行或存储故障，P1 为核心交付失败，P2 为局部功能故障，P3 为可重试问题。受影响配置按有 `trace_id` 的摘要去重。恢复事件只用于能关联的重试流程。没有相应的开始或完成信号时，恢复率不可用。
- 配置标识不等同于用户身份。宿主未暴露版本时 `dsh_version` 为 unknown。不是所有业务失败都包含异常对象、第三方码或 HTTP 状态。

## v0.13.144 起的诊断字段

| 排查目标 | 先看哪些字段 |
| --- | --- |
| 保存反复重试 | 用 `trace_id` 跟踪单个保存作业，`task_trace_id` 关联调研任务。先看 `save_role` 和 `save_step`，再查 `failure_reason`、`vendor_code`。`status_source=workbench` 表示工作台生成的状态码，仅凭 `http_status` 无法确定飞书服务异常。 |
| 保存卡在哪一步 | `draft_verify` 是草稿核验，`create_check` 是创建后查找，`fetch` 是读取，`revision_check` 是版本检查，`facts_verify`、`report_verify`、`index_verify` 分别核验事实与来源、正文和索引。 |
| 模型与交付 | `turn_end` 是宿主轮次结果，`model_code` 仅保留已知错误类别。正常结束但没有有效交付时看 `supplement_count`。不采集自定义模型名、原始报错或内容。 |
| 微信报告推送 | 在 `error_summary` 筛选 `module=wechat`、`stage=notify`。`wechat_ret` 和 `wechat_errcode` 只保留接口返回的数值码，`http_status` 可为 200。`delivery_reason` 区分拒收、凭证过期、超时、网络异常和结果未确认。旧版记录不能回填。 |
| 绑定与监听 | `operation` 区分扫码、授权确认、监听启动、连接中断、微信连接和轮询。绑定或注册接口的 409 记录为 `FEISHU_CONFLICT`，后台核验未通过时看 `background_verify`。 |
| 恢复情况 | `retry_state` 区分等待、暂停、耗尽和恢复。`next_retry_ms` 是首次样本预计等待时间，`retry_count` 是窗口内最高计数。`retry_failed` 表示一次重试失败，`retry_exhausted` 表示日报自动重试或原会话补交达到上限。`error_recovered.recovery_ms` 是从首次观测故障到恢复的毫秒数。 |

保存作业分开聚合，错误仍按 `occurrences` 求和。恢复事件可能先于延迟上报的摘要到达。新旧版本错误指纹可能不同，跨版本按模块、步骤和错误码比较。连接重建只说明通道恢复，不能证明此前消息已送达。微信近期消息编号仅按绑定加盐后保存在本机，不进入诊断数据。

## v0.13.147 起的生成、推送和退出统计

[直接打开 PostHog 七天统计表](https://us.posthog.com/project/816722/activity/events#q=%7B%22kind%22%3A%22DataTableNode%22%2C%22full%22%3Atrue%2C%22source%22%3A%7B%22kind%22%3A%22HogQLQuery%22%2C%22query%22%3A%22SELECT%20metric%2C%20segment%2C%20count%28%29%20AS%20samples%2C%20countIf%28outcome%20IN%20%28%27success%27%2C%27partial%27%29%29%20AS%20successes%2C%20countIf%28outcome%20%3D%20%27no_updates%27%29%20AS%20no_updates%2C%20countIf%28outcome%20%3D%20%27failed%27%29%20AS%20failures%2C%20countIf%28outcome%20%3D%20%27interrupted%27%29%20AS%20interruptions%2C%20countIf%28outcome%20%3D%20%27unclean%27%29%20AS%20unclean_exits%2C%20round%28100.0%20%2A%20countIf%28outcome%20IN%20%28%27success%27%2C%27partial%27%29%29%20%2F%20count%28%29%2C%202%29%20AS%20success_pct%2C%20round%28100.0%20%2A%20countIf%28outcome%20IN%20%28%27success%27%2C%27partial%27%2C%27no_updates%27%29%29%20%2F%20count%28%29%2C%202%29%20AS%20normal_pct%2C%20round%28100.0%20%2A%20countIf%28outcome%20%3D%20%27failed%27%29%20%2F%20count%28%29%2C%202%29%20AS%20failure_pct%2C%20round%28100.0%20%2A%20countIf%28outcome%20%3D%20%27interrupted%27%29%20%2F%20count%28%29%2C%202%29%20AS%20interrupted_pct%2C%20round%28100.0%20%2A%20countIf%28outcome%20%3D%20%27unclean%27%29%20%2F%20count%28%29%2C%202%29%20AS%20unclean_pct%2C%20countIf%28attempts%20%3E%201%29%20AS%20retried%2C%20round%28100.0%20%2A%20countIf%28attempts%20%3E%201%20AND%20outcome%20IN%20%28%27success%27%2C%27partial%27%2C%27no_updates%27%29%29%20%2F%20nullIf%28countIf%28attempts%20%3E%201%29%2C%200%29%2C%202%29%20AS%20retry_success_pct%20FROM%20%28%20SELECT%20properties.metric%20AS%20metric%2C%20multiIf%28properties.metric%20IN%20%28%27push%27%2C%27binding%27%29%2C%20properties.channel%2C%20properties.metric%20%3D%20%27generation%27%2C%20properties.report_kind%2C%20%27runtime%27%29%20AS%20segment%2C%20properties.metric_id%20AS%20item_id%2C%20argMax%28properties.result%2C%20tuple%28timestamp%2C%20toInt%28properties.retry_count%29%29%29%20AS%20outcome%2C%20count%28%29%20AS%20attempts%20FROM%20events%20WHERE%20event%20%3D%20%27service_result%27%20AND%20timestamp%20%3E%3D%20now%28%29%20-%20INTERVAL%207%20DAY%20AND%20properties.metric_id%20IS%20NOT%20NULL%20AND%20%28properties.deployment_environment%20IS%20NULL%20OR%20properties.deployment_environment%20%3D%20%27production%27%29%20AND%20timestamp%20%3E%3D%20toDateTime%28multiIf%28%20properties.plugin_version%20%3D%20%270.13.198%27%2C%201797863630%2C%20properties.plugin_version%20%3D%20%270.13.197%27%2C%201797862022%2C%20properties.plugin_version%20%3D%20%270.13.196%27%2C%201797853427%2C%20properties.plugin_version%20%3D%20%270.13.195%27%2C%201797840319%2C%20properties.plugin_version%20%3D%20%270.13.194%27%2C%201797831870%2C%20properties.plugin_version%20%3D%20%270.13.193%27%2C%201797828947%2C%20properties.plugin_version%20%3D%20%270.13.192%27%2C%201797788903%2C%20properties.plugin_version%20%3D%20%270.13.191%27%2C%201797787025%2C%20properties.plugin_version%20%3D%20%270.13.190%27%2C%201797783575%2C%20properties.plugin_version%20%3D%20%270.13.189%27%2C%201797776962%2C%20properties.plugin_version%20%3D%20%270.13.187%27%2C%201797775223%2C%20properties.plugin_version%20%3D%20%270.13.186%27%2C%201797771488%2C%20properties.plugin_version%20%3D%20%270.13.185%27%2C%201797769805%2C%20properties.plugin_version%20%3D%20%270.13.184%27%2C%201797761139%2C%20properties.plugin_version%20%3D%20%270.13.183%27%2C%201797752577%2C%20properties.plugin_version%20%3D%20%270.13.182%27%2C%201797699565%2C%20properties.plugin_version%20%3D%20%270.13.181%27%2C%201797665285%2C%20properties.plugin_version%20%3D%20%270.13.180%27%2C%201797612137%2C%20properties.plugin_version%20%3D%20%270.13.179%27%2C%201797606069%2C%20properties.plugin_version%20%3D%20%270.13.178%27%2C%201797604035%2C%20properties.plugin_version%20%3D%20%270.13.177%27%2C%201797581752%2C%20properties.plugin_version%20%3D%20%270.13.176%27%2C%201797578330%2C%20properties.plugin_version%20%3D%20%270.13.174%27%2C%201797573166%2C%20properties.plugin_version%20%3D%20%270.13.172%27%2C%201797568880%2C%20properties.plugin_version%20%3D%20%270.13.171%27%2C%201797533095%2C%20properties.plugin_version%20%3D%20%270.13.170%27%2C%201797524641%2C%20properties.plugin_version%20%3D%20%270.13.169%27%2C%201797517730%2C%20properties.plugin_version%20%3D%20%270.13.168%27%2C%201797515781%2C%20properties.plugin_version%20%3D%20%270.13.167%27%2C%201797448428%2C%20properties.plugin_version%20%3D%20%270.13.166%27%2C%201797440889%2C%20properties.plugin_version%20%3D%20%270.13.165%27%2C%201797421674%2C%20properties.plugin_version%20%3D%20%270.13.164%27%2C%201797419445%2C%20properties.plugin_version%20%3D%20%270.13.163%27%2C%201797413450%2C%20properties.plugin_version%20%3D%20%270.13.160%27%2C%201797407496%2C%20properties.plugin_version%20%3D%20%270.13.159%27%2C%201797399370%2C%20properties.plugin_version%20%3D%20%270.13.158%27%2C%201797396356%2C%20properties.plugin_version%20%3D%20%270.13.157%27%2C%201797391487%2C%20properties.plugin_version%20%3D%20%270.13.156%27%2C%201797356565%2C%20properties.plugin_version%20%3D%20%270.13.153%27%2C%201797352139%2C%20properties.plugin_version%20%3D%20%270.13.152%27%2C%201797348394%2C%20properties.plugin_version%20%3D%20%270.13.151%27%2C%201797345799%2C%20properties.plugin_version%20%3D%20%270.13.150%27%2C%201797342680%2C%20properties.plugin_version%20%3D%20%270.13.148%27%2C%201797339022%2C%20properties.plugin_version%20%3D%20%270.13.147%27%2C%201797336283%2C%20properties.plugin_version%20%3D%20%270.13.146%27%2C%201797332558%2C%20properties.plugin_version%20%3D%20%270.13.144%27%2C%201797325920%2C%20properties.plugin_version%20%3D%20%270.13.143%27%2C%201797324454%2C%20properties.plugin_version%20%3D%20%270.13.142%27%2C%201797323031%2C%20properties.plugin_version%20%3D%20%270.13.141%27%2C%201797313781%2C%20properties.plugin_version%20%3D%20%270.13.140%27%2C%201797309104%2C%20properties.plugin_version%20%3D%20%270.13.139%27%2C%201797307498%2C%20properties.plugin_version%20%3D%20%270.13.137%27%2C%201797305582%2C%20properties.plugin_version%20%3D%20%270.13.135%27%2C%201797271899%2C%20properties.plugin_version%20%3D%20%270.13.134%27%2C%201797266497%2C%20properties.plugin_version%20%3D%20%270.13.133%27%2C%201797261991%2C%200%29%2C%20%27UTC%27%29%20GROUP%20BY%20distinct_id%2C%20metric%2C%20segment%2C%20item_id%20%29%20GROUP%20BY%20metric%2C%20segment%20ORDER%20BY%20metric%2C%20segment%22%7D%7D)，或在 SQL 编辑器运行 [最近 7 天统计](service-rates.sql)。按观察窗口内最后一次结果去重，先看样本量，再看百分比。无样本时没有对应行，重试分母为零则显示空值。无需把异常或重试日志加进分母。筛选计划任务时在内层加 `AND properties.trigger = 'scheduled'`，只用于生成指标。

| 行 | 分母 | 分子 |
| --- | --- | --- |
| generation | 已有终态的公司日报、专题日报、周报、专题汇总，分别统计 | success_pct 为报告交付率，包含旧版 partial，normal_pct 另含确认无更新。资料缺口不影响成功判定 |
| binding | 飞书个人授权、微信扫码授权各自已有终态的流程，含换绑、取消、中断和过期 | 授权确认成功。微信后续首条私信激活不计入扫码授权，飞书应用注册另计 |
| push | 微信和飞书各自进入通知流程并取得结果的报告消息 | 通道确认发送。飞书发送前授权失败计失败，未绑定而跳过的微信和去重跳过的发送不计。无法判断用户是否阅读 |
| shutdown | 下次启动时可以确认上次阶段的运行记录，按上次插件版本归属 | success_pct 为正常退出率，unclean_pct 为未确认正常退出率。旧标记、已知启动失败和还未再次启动的实例不进分母 |
| retry_success_pct | 窗口内同一编号观测到多次结果 | 最新结果正常，包含确认无更新 |

`service_result` 每次结果独立上报，`metric_id` 为随机编号。关联状态本地保留七天，长时间未活动后再次尝试可能重新计数。生成按任务，微信按消息，飞书按通知。一份报告可能有多条通知。按结果发生时间统计，未启动、未到终态及未上报的任务不可见，不能据此推算计划覆盖率。旧版本无法回填。

- `task_age_ms` 从创建到本次结果，`backlog_days` 按北京时间从创建日到本轮开始日，`execution_ms` 取最近一次执行记录的起止差，包含本轮等待和保存时间。无可信时间时留空。`run_number` 从 1 开始。原有 `duration_ms` 保留兼容。
- `model_code` 按凭据、权限、额度、限流、上下文、输出上限、超时、网络、服务端、模型不存在、参数及内容过滤区分。宿主只给通用码时保留 PI_AI_ERROR，未知码为 OTHER，未给码为 MISSING_CODE。只上报固定分类。
- `UNCLEAN_EXIT` 查看 `previous_version`、`last_phase`（启动、运行、关闭中）、`active_tasks` 和 `queued_tasks`。每分钟仅在本机更新一次状态。`uptime_ms` 截至最后记录，`heartbeat_gap_ms` 包含离线时间，无法单凭它认定崩溃。

## v0.13.153 起排查调研与提交异常

在 PostHog 的 Activity 中选择失败的 `task_completed` 或 `error_summary`，复制 `trace_id` 过滤同一任务。按 `run_number` 分轮次，再用 `submission_id` 关联单次保存提交。新建的队列提交脚本支持回执，旧脚本可能只有服务端记录。关闭遥测后不收集这些事件。

| 事件或字段 | 如何判断 |
| --- | --- |
| `report_submission`，`source=client` | `started` 表示提交脚本已启动，`invalid_json` 表示输入解析失败，`transport_error` 表示请求未获得响应，`invalid_response` 表示响应无法确认。只有读到 `accepted:true` 才记录 `acknowledged` 和 `ack_received=true`，仅确认脚本收到了回执。 |
| `report_submission`，`source=server` | `received` 表示工作台收到可关联的请求。看 `validation_result`、`rejection_reason`、`http_status` 区分结构、业务校验、冲突、授权及服务异常。`accepted` 仅代表提交被接受。归档和通知仍查 `service_result`。 |
| `interrupt_reason` | `user_cancel` 表示工作台取消入口，`session_cancel` 表示宿主会话返回取消或中止，`plugin_shutdown` 表示关闭过程，`restart_recovery` 表示启动时处理遗留任务。宿主明确给出替换或超时才分别归为 `session_replaced`、`timeout`。其余为 `unknown`。启动恢复无法判断上一次是更新、强退还是宿主重启。 |
| 模型异常 | `model_provider`、`model_name` 根据宿主请求路由归类，`host_error_code` 仅保留已知码，结合 `model_code`、`turn_end` 和 `last_tool` 排查。未识别的名称统一为 other。缺少信号时留空。 |
| 模型耗时 | `model_step_ms` 为最后一步从开始到最近一次模型返回的观测耗时，含该步重试。`model_retry_count` 为本轮各步内重复返回的次数，不含宿主未公开的底层网络重试。整份报告的重试看 `retry_count`。 |

同一提交会有多条事件，客户端与服务端并行记录，顺序可能交错。回执记录尽力发送，缺失不能证明没有提交。不要用事件条数计算报告数。仅采集固定类别、数值和匿名关联编号，不上传工具参数、原始错误、报告正文或自定义路由。

## v0.13.166 诊断

- 在 PostHog Activity 选 `service_result`，筛选 `metric=generation`、`gap_reason` 有值。按 `gap_reason` 分组，分别查看搜索失败、关键来源不可用、无法核实、同步未完成。Agent 未给出有效原因时记 `unknown`。搜索失败和报告缺失可以同时发生，不能据此断定因果。
- `search_calls`、`search_succeeded`、`search_failed` 只统计本轮可观测的 web_search 调用。未匹配或未明确返回状态的调用不算成功。按明确结果统计成功率时，用成功数之和除以成功与失败数之和。无调用数据时留空。`search_last_error` 为最近一次失败类别。余额不足归入 QUOTA_EXCEEDED。
- 筛选 `retry_exhausted`、`retry_state=exhausted`，按 `save_role` 和 `save_step` 查看创建核对（create_check）、事实读回（facts_verify）等环节。`save_wait_ms` 从本轮首次记录失败起算，升级前等待时间可能缺失。用 `task_trace_id` 对应报告的 `trace_id`。
- `binding_started` 与绑定终态共用随机 `metric_id`。按 `channel`、`rebind`、`binding_phase` 和 `binding_outcome` 细分。过期计失败，取消计中断。复用二维码和重复轮询不另计。插件异常退出可能没有终态。
- 这些诊断沿用现有开关。不上报搜索词、工具原文、报告正文、验证码、账号或文档链接。

## v0.13.170 启动、授权和重试诊断

[七天统计表](service-rates.sql) 自动包含 startup 行。在 PostHog Activity 选择事件和相应字段即可下钻。

| 事件与过滤条件 | 如何定位 |
| --- | --- |
| `service_result` 的 `metric=startup` | 每次可观测启动计一次，按 `os`、`plugin_version` 分组。失败时用 `trace_id` 关联 `START_FAILED`，查看 `startup_step`、`startup_code`、`sqlite_code`、`startup_retries` 和 `elapsed_ms`。重试次数只统计初始化时的临时忙。数据库或采集队列建立前的故障可能无法上报，离线记录要等下次可发送时才能看到。 |
| `service_result` 的 `metric=binding` | 飞书按 `binding_step` 区分 CLI 检查、账号检查、发起授权、生成码、扫码、设备码兑换、在线身份核验。结合 `failure_reason`、`setup_retried` 及 `qr_renderer` 查看原因和恢复路径。仅统计个人授权，应用注册单独查看本机日志。 |
| `error_summary` 的 `retry_state=paused_quota` | 当前任务因模型额度暂停巡检。按 `trace_id` 关联后续手动重试。工具搜索失败不会触发这项暂停。 |
| `service_result` 的 `metric=generation` | `post_failure_fetch_calls`、`post_failure_fetch_successes`、`post_failure_fetch_failures`、`post_failure_fetch_last_error` 表示同轮首次搜索失败后观察到的网页读取。仍需配合 `gap_reason` 和最终结果判断资料是否补齐。 |
| `error_summary` 的 `operation=wechat_connect` 或 `wechat_poll` | `next_retry_ms` 为样本的重连等待时间。用 `trace_id` 关联 `error_recovered`，查看恢复耗时。 |
| `service_result` 的 `metric=shutdown` | `exit_context` 区分正常关闭、启动或关闭中断、版本变化以及进程变更。`plugin_changed`、`host_changed`、`same_process` 为独立信号。进程号和启动时间仅在本机比较，无法判断时留空。未确认正常关闭不等于崩溃，版本变化也不能单独证明退出原因。 |

## v0.13.178 起的重试效果

[打开 PostHog 最近七天重试统计表](https://us.posthog.com/project/816722/activity/events#q=%7B%22kind%22%3A%22DataTableNode%22%2C%22full%22%3Atrue%2C%22source%22%3A%7B%22kind%22%3A%22HogQLQuery%22%2C%22query%22%3A%22SELECT%20channel%2C%20count%28%29%20AS%20samples%2C%20countIf%28outcome%20IN%20%28%27waiting%27%2C%27network%27%2C%27authorization%27%2C%27restart%27%2C%27reply%27%29%29%20AS%20pending%2C%20countIf%28retried%29%20AS%20retried_items%2C%20countIf%28offline%29%20AS%20offline_items%2C%20round%28100.0%20%2A%20countIf%28first_result%20%3D%20%27success%27%20OR%20%28outcome%20%3D%20%27partial%27%20AND%20NOT%20retried%29%29%20%2F%20nullIf%28countIf%28first_result%20IN%20%28%27success%27%2C%27failed%27%2C%27unknown%27%29%29%2C%200%29%2C%202%29%20AS%20first_success_pct%2C%20round%28100.0%20%2A%20countIf%28auto_recovered%20OR%20%28outcome%20%3D%20%27partial%27%20AND%20retried%20AND%20NOT%20exhausted%20AND%20NOT%20manual%29%29%20%2F%20nullIf%28countIf%28retried%29%2C%200%29%2C%202%29%20AS%20auto_recovery_pct%2C%20round%28100.0%20%2A%20countIf%28outcome%20IN%20%28%27success%27%2C%27no_updates%27%2C%27partial%27%29%29%20%2F%20count%28%29%2C%202%29%20AS%20final_success_pct%2C%20round%28avgIf%28recovery_ms%2C%20outcome%20IN%20%28%27success%27%2C%27no_updates%27%2C%27partial%27%29%20AND%20recovery_ms%20IS%20NOT%20NULL%29%20%2F%201000.0%2C%201%29%20AS%20avg_recovery_seconds%2C%20round%28100.0%20%2A%20countIf%28exhausted%29%20%2F%20nullIf%28countIf%28retried%29%2C%200%29%2C%202%29%20AS%20exhausted_pct%2C%20round%28100.0%20%2A%20countIf%28offline%20AND%20outcome%20IN%20%28%27success%27%2C%27no_updates%27%2C%27partial%27%29%29%20%2F%20nullIf%28countIf%28offline%29%2C%200%29%2C%202%29%20AS%20offline_recovery_pct%2C%20if%28channel%20%3D%20%27report%27%2C%20NULL%2C%20round%28100.0%20%2A%20countIf%28uncertain%29%20%2F%20count%28%29%2C%202%29%29%20AS%20unknown_pct%20FROM%20%28%20SELECT%20properties.channel%20AS%20channel%2C%20properties.metric_id%20AS%20item_id%2C%20argMax%28properties.retry_state%2C%20toInt%28properties.sequence%29%29%20AS%20outcome%2C%20argMax%28properties.first_result%2C%20toInt%28properties.sequence%29%29%20AS%20first_result%2C%20argMax%28properties.was_retried%2C%20toInt%28properties.sequence%29%29%20AS%20retried%2C%20argMax%28properties.was_offline%2C%20toInt%28properties.sequence%29%29%20AS%20offline%2C%20argMax%28properties.was_exhausted%2C%20toInt%28properties.sequence%29%29%20AS%20exhausted%2C%20argMax%28properties.was_unknown%2C%20toInt%28properties.sequence%29%29%20AS%20uncertain%2C%20argMax%28properties.manual%2C%20toInt%28properties.sequence%29%29%20AS%20manual%2C%20argMax%28properties.auto_recovered%2C%20toInt%28properties.sequence%29%29%20AS%20auto_recovered%2C%20argMax%28toIntOrNull%28toString%28properties.recovery_ms%29%29%2C%20toInt%28properties.sequence%29%29%20AS%20recovery_ms%20FROM%20events%20WHERE%20event%20%3D%20%27retry_status%27%20AND%20timestamp%20%3E%3D%20now%28%29%20-%20INTERVAL%207%20DAY%20AND%20properties.metric_id%20IS%20NOT%20NULL%20AND%20%28properties.deployment_environment%20IS%20NULL%20OR%20properties.deployment_environment%20%3D%20%27production%27%29%20AND%20timestamp%20%3E%3D%20toDateTime%28multiIf%28%20properties.plugin_version%20%3D%20%270.13.198%27%2C%201797863630%2C%20properties.plugin_version%20%3D%20%270.13.197%27%2C%201797862022%2C%20properties.plugin_version%20%3D%20%270.13.196%27%2C%201797853427%2C%20properties.plugin_version%20%3D%20%270.13.195%27%2C%201797840319%2C%20properties.plugin_version%20%3D%20%270.13.194%27%2C%201797831870%2C%20properties.plugin_version%20%3D%20%270.13.193%27%2C%201797828947%2C%20properties.plugin_version%20%3D%20%270.13.192%27%2C%201797788903%2C%20properties.plugin_version%20%3D%20%270.13.191%27%2C%201797787025%2C%20properties.plugin_version%20%3D%20%270.13.190%27%2C%201797783575%2C%20properties.plugin_version%20%3D%20%270.13.189%27%2C%201797776962%2C%20properties.plugin_version%20%3D%20%270.13.187%27%2C%201797775223%2C%20properties.plugin_version%20%3D%20%270.13.186%27%2C%201797771488%2C%20properties.plugin_version%20%3D%20%270.13.185%27%2C%201797769805%2C%20properties.plugin_version%20%3D%20%270.13.184%27%2C%201797761139%2C%20properties.plugin_version%20%3D%20%270.13.183%27%2C%201797752577%2C%20properties.plugin_version%20%3D%20%270.13.182%27%2C%201797699565%2C%20properties.plugin_version%20%3D%20%270.13.181%27%2C%201797665285%2C%20properties.plugin_version%20%3D%20%270.13.180%27%2C%201797612137%2C%20properties.plugin_version%20%3D%20%270.13.179%27%2C%201797606069%2C%20properties.plugin_version%20%3D%20%270.13.178%27%2C%201797604035%2C%20properties.plugin_version%20%3D%20%270.13.177%27%2C%201797581752%2C%20properties.plugin_version%20%3D%20%270.13.176%27%2C%201797578330%2C%20properties.plugin_version%20%3D%20%270.13.174%27%2C%201797573166%2C%20properties.plugin_version%20%3D%20%270.13.172%27%2C%201797568880%2C%20properties.plugin_version%20%3D%20%270.13.171%27%2C%201797533095%2C%20properties.plugin_version%20%3D%20%270.13.170%27%2C%201797524641%2C%20properties.plugin_version%20%3D%20%270.13.169%27%2C%201797517730%2C%20properties.plugin_version%20%3D%20%270.13.168%27%2C%201797515781%2C%20properties.plugin_version%20%3D%20%270.13.167%27%2C%201797448428%2C%20properties.plugin_version%20%3D%20%270.13.166%27%2C%201797440889%2C%20properties.plugin_version%20%3D%20%270.13.165%27%2C%201797421674%2C%20properties.plugin_version%20%3D%20%270.13.164%27%2C%201797419445%2C%20properties.plugin_version%20%3D%20%270.13.163%27%2C%201797413450%2C%20properties.plugin_version%20%3D%20%270.13.160%27%2C%201797407496%2C%20properties.plugin_version%20%3D%20%270.13.159%27%2C%201797399370%2C%20properties.plugin_version%20%3D%20%270.13.158%27%2C%201797396356%2C%20properties.plugin_version%20%3D%20%270.13.157%27%2C%201797391487%2C%20properties.plugin_version%20%3D%20%270.13.156%27%2C%201797356565%2C%20properties.plugin_version%20%3D%20%270.13.153%27%2C%201797352139%2C%20properties.plugin_version%20%3D%20%270.13.152%27%2C%201797348394%2C%20properties.plugin_version%20%3D%20%270.13.151%27%2C%201797345799%2C%20properties.plugin_version%20%3D%20%270.13.150%27%2C%201797342680%2C%20properties.plugin_version%20%3D%20%270.13.148%27%2C%201797339022%2C%20properties.plugin_version%20%3D%20%270.13.147%27%2C%201797336283%2C%20properties.plugin_version%20%3D%20%270.13.146%27%2C%201797332558%2C%20properties.plugin_version%20%3D%20%270.13.144%27%2C%201797325920%2C%20properties.plugin_version%20%3D%20%270.13.143%27%2C%201797324454%2C%20properties.plugin_version%20%3D%20%270.13.142%27%2C%201797323031%2C%20properties.plugin_version%20%3D%20%270.13.141%27%2C%201797313781%2C%20properties.plugin_version%20%3D%20%270.13.140%27%2C%201797309104%2C%20properties.plugin_version%20%3D%20%270.13.139%27%2C%201797307498%2C%20properties.plugin_version%20%3D%20%270.13.137%27%2C%201797305582%2C%20properties.plugin_version%20%3D%20%270.13.135%27%2C%201797271899%2C%20properties.plugin_version%20%3D%20%270.13.134%27%2C%201797266497%2C%20properties.plugin_version%20%3D%20%270.13.133%27%2C%201797261991%2C%200%29%2C%20%27UTC%27%29%20GROUP%20BY%20distinct_id%2C%20channel%2C%20item_id%20%29%20GROUP%20BY%20channel%20ORDER%20BY%20channel%22%7D%7D)，也可在 SQL 编辑器运行 [retry-rates.sql](retry-rates.sql)。

`retry_status` 按报告任务、飞书通知、微信通知分别记录状态变化。每项使用随机 `metric_id`，以 `sequence` 取观察窗口内最后一条记录。重复巡检不增加样本。文档链接、收件人、报告标题、错误原文和本地任务编号均不上报。这里只统计已启用遥测、并在窗口内有新状态的客户端。

| 字段 | 口径 |
| --- | --- |
| first_success_pct | 首次明确成功数除以已有首轮结果的样本，纯等待不参与。无更新按正常交付处理，已生成的报告含资料缺口也计成功 |
| auto_recovery_pct | 自动重试后成功数除以发生过自动重试的样本。人工补发、人工确认不算自动恢复 |
| final_success_pct | 截至查询时已成功或无更新的样本占比，含人工处理，等待中的样本计入分母 |
| avg_recovery_seconds | 从首次异常或等待到成功的平均秒数，包含离线时间，首次直接成功不参与 |
| exhausted_pct | 曾用尽次数的样本占自动重试样本的比例 |
| offline_recovery_pct | 检测到网络不可用后恢复成功的样本占曾等待网络的样本比例 |
| unknown_pct | 曾有送达结果未知的通知占该渠道样本的比例，仅适用于飞书和微信 |

网络判断使用本机网络接口、原账号在线核验和通道返回的连接错误。工作台关闭期间本机没有定时器，不产生尝试。重新启动后，先复核原账号、目录及任务有效期。若未能确认消息是否已发出，飞书会尝试核对私聊记录，微信保留人工核对入口。自动重试统计与历史 `service_result` 按结果上报的次数可能不同。

## 原生报告回执（v0.13.180 起）

在 PostHog 查看 `service_result` 的 `metric=generation`，按 `receipt_error` 分组，筛选 `receipt_recovered=true` 看最终验收成功的恢复任务。失败可用相同 `trace_id` 查看 `error_summary`。同一任务也可能上报 `task_completed`，请分开统计。

- `receipt_error` 记录首次异常，`receipt_last_error` 记录最近一次异常。常见值包括 missing、invalid_json、missing_field、request_mismatch、verification_failed。
- `receipt_wait_ms` 累计各轮文件轮询等待，最多 15000 毫秒，不含模型耗时。`receipt_repair_count` 是本次运行发起补交的次数，范围 0 至 2，独立于任务重试次数。
- `receipt_recovery_method` 区分直接读取（none）、晚到（delayed_read）、格式修正（format_repair）、原会话补交（ai_resubmit）及缺状态时的飞书核对（feishu_readback）。采用某种方式不代表验收成功，须结合 `receipt_recovered` 和 `document_verified` 判断。
- 新字段只记录枚举、数值和布尔值，不上传回执原文、任务编号、路径或链接。

## 连接与交付诊断（v0.13.181 起）

- 微信接收按 `operation`、`network_error_stage`、`network_error_code` 查看 DNS、TCP、TLS、代理、超时或接口拒绝。没有确切证据时标记 unknown。按配置与 `trace_id` 合并一轮断线，匹配 `error_recovered` 和 `recovery_ms`。汇总记录的 `occurrences` 是尝试次数，`reconnect_attempt` 是该摘要首次记录的下一次重连序号。旧版可能把不同轮次合为一条。超过 90 秒的 `long_cycle` 只表示接收循环耗时异常，无法区分系统休眠与事件循环阻塞。
- 微信通知按 `retry_status` 的 `metric_id` 和最大 `sequence` 看最新补发结果。用 `waited_for_reply` 筛选曾等待回复的消息，`reply_wait_ms` 从首次等待计到首次离开等待状态，包含调度和发送耗时。待回复数量按最新状态 reply 统计。不根据 -2 推算额度。
- 任务模型错误按 `model_code`、`host_error_code`、`model_http_status` 排查。只有当轮宿主明确返回模型配置问题才暂停，`paused_model_auth` 表示需修正模型鉴权，`paused_model_missing` 表示需重新选模型。搜索工具失败不会暂停自动重试。
- `ai_failure_stage`、`agent_failure_reason`、`ai_output_started`、`report_generated` 区分模型、生成、写入与交付。AI 自述已生成不能替代飞书交付核验。没有结果时保留未知。按 `receipt_missing_field`、`receipt_request_match`、`receipt_resubmit_result` 和 `document_verification_step` 排查。目录未找到文档只表示未在该目录确认，不推断文档不存在。
- 启动重试看 `startup_recovered`、`startup_error_kind` 和已有的步骤、错误码。退出查看 `exit_context` 和上次心跳的活跃、排队任务数。重启影响按 `restart_affected` 和同任务最后一次结果统计，包含人工恢复。未正常关闭不能直接计为程序崩溃。CLI 安装按 `cli_install_stage` 和 `cli_install_reason` 聚合。

## 保存恢复、工作区和消息关联（v0.13.182 起）

- 飞书队列保存出错时，在 `error_summary` 按 `module=archive` 和 `trace_id` 查看同一保存项。用 `task_trace_id` 关联所属任务。创建结果 `create_result` 区分 success、rejected、timeout、missing_url、unknown。目录核对的 `lookup_result` 区分 by_id、by_title、not_found、multiple、invalid_link、denied、truncated 和 query_failed。仅在完成目录匹配时提供 `lookup_match_count`。未找到不能证明文档没有创建。保存等待、暂停、次数耗尽时 `save_recovery_result` 分别为 waiting、stopped、exhausted。关联同一编号的 `error_recovered` 查看 auto_success 或 manual_success。未发生错误的保存不额外上报。
- `service_result` 筛选 `metric=startup`，查看 `workspace_step`、`workspace_error_kind`、`workspace_retries`、`workspace_recovered` 和 `workspace_unbound_sessions`。最后一个字段统计未能重新关联的历史会话数。启动成功时也可能有历史会话未关联。重试仅针对工作区初始化，最多两次。
- 飞书 HTTP 409 的 `error_summary` 筛选 `code=FEISHU_CONFLICT`。按 `operation` 和 `conflict_reason` 区分流程缺失、替换、过期、应用变化、并发占用、权限、扫码待确认、设备码兑换超时等。请求冲突次数与授权失败流程数分别统计，授权终态仍看 `service_result` 的 binding。
- 微信按同一匿名配置与 `delivery_trace_id` 关联 `error_summary`、`retry_status` 和 `service_result`。按最大 `sequence` 读取重试状态，用 `waited_for_reply` 和 `reply_delivery_result` 判断收到回复后有无恢复。通知计数仍按原 `metric_id` 去重。关联号随机生成，跨重启保留，连续七天没有活动后可能重建。历史记录不回填。文档编号、标题、目录、账号、授权码、消息内容和原始错误均不上传。

## v0.13.183 飞书授权检查

- 在 PostHog 筛选 `event = error_summary`、`properties.module = feishu`、`properties.operation = binding_status`。即使查询接口返回 HTTP 200，授权状态无法读取时也会记录 `AUTH_FAILED`。按 `failure_reason`、`cli_exit_code`、`cli_response_kind` 和 `duration_ms` 排查。无数字退出码时省略退出码。未登录、正常等待扫码与本机凭据延后核验不计为检查异常。
- `cli_response_kind` 区分 `valid`、`invalid_json`、`invalid_schema`、`rejected`、`no_output`。同一应用配置后续联网检查确认已绑定时，`error_recovered` 关联最近一次失败的 `trace_id`。同类重复错误仍按五分钟聚合。
- 只使用 `service_result` 中 `metric = binding`、`channel = feishu` 的终态计算绑定成功率。`exchange_timeouts` 是单次授权流程中换码超时次数，`timeout_recovered` 表示通过超时后的在线核验确认成功，`retry_count` 是首次换码以外的换码次数。状态检查和再次点击不会额外增加绑定流程数。
- 未绑定用户可在弹窗或「设置 → 平台日志」查看最近 12 条脱敏检查。记录仅留在当前进程内存中，重启后清空。排查时只需提供时间、版本、阶段、错误码、响应类别和耗时，无需原始命令输出或授权二维码。

## v0.13.185 起的管家修复统计

在 PostHog 筛选 `workbench_repair`，按 `area` 和 `error_code` 汇总。用户主动点击并进入原生提交阶段时记录 `requested`。按请求标识和原生轮次在本地匹配回复，只有单独完成的对应轮次才从回复归类 `root_cause` 和 `repair_action`。这两个字段是关键词分类，无法识别时为 `unknown`。排查时可按出现频率筛选需要跟进的类别。

`completed` 表示会话正常回复，实际修复效果仍需验证。合并输入记作 `mixed`，中断记作 `interrupted`，提交未确认记作 `rejected`，等待超过 30 分钟记作 `timeout`。插件退出会停止监听。关闭采集后仍可使用修复会话。事件沿用现有环境字段和离线队列，不含原始报错、会话和请求 ID、用户输入、模型回复或工具参数。

### 模型异常与原任务修复

工作台通过 DSH 原生轮次的失败类型判断模型状态。模型选择服务可用时，受工作台管理的会话发生模型鉴权、额度、权限、模型缺失、限流或超时错误，会直接记录 `workbench_repair` 的 `model_error` 事件。只上传固定分类，`check_model` 和 `retry` 分别表示建议检查设置和重试，不代表用户已经执行。原有报告失败事件也保留模型分类。报告原会话和管家会话均按本次修复请求匹配回复，不把后续追问算作修复结果。

## 0.13.192 起的恢复与修复指标

在 [PostHog Activity](https://us.posthog.com/project/816722/activity/events) 里按版本和事件过滤。以北京时间选择观测日。新版本才有下列字段，缺失值表示尚无证据。

| 场景 | 事件和字段 | 判读方法 |
| --- | --- | --- |
| 报告目录 | `task_completed`、`service_result` 或 `error_summary` 的 `document_folder_source`、`directory_result`、`directory_reads`、`directory_wait_ms`、`directory_recovered` | `report` 使用明确回执，`topic` 和 `daily` 分别从专题和日报目录补全。若同时出现 `directory_recovered=true`、`directory_reason=report_parent` 和 `directory_result=matched`，表示核对飞书原文后纠正了专题目录回执。目录恢复只表示找到文档，仍须核验内容。等待时间只算计划延时。 |
| 绑定和环境 | `feishu_cli_setup` 的 `trigger`、`previous_cli_version`、`cli_version`、`rechecked` 和 `result` | 按缺失和版本不兼容分别计算安装复检成功率。仅统计触发自动安装的操作。安装成功后仍需确认账号身份。 |
| 账号受限 | `error_summary` 的 `failure_reason=FEISHU_POLICY_RESTRICTED`，随后按 `trace_id` 关联 `error_recovered` | 五分钟内相同状态轮询去重。换绑完成后 `binding_resolution=rebound` 表示另一绑定范围可用，不能推断原账号解除限制。绑定成功率仍使用 `service_result` 的 `metric=binding`。 |
| 微信补发 | `retry_status` 的 `channel=wechat`、`pending_count`、`reply_age_bucket`、`waited_for_reply` 和 `reply_delivery_result` | 收到回复的时间只报区间。按 `metric_id` 取最大 `sequence`，待回复后恢复率为最终成功数除以曾等待回复数。单列仍等待和人工确认，不累计各次待补发快照。 |
| 切换模型 | `task_completed` 或生成指标的 `model_switch_retry=true` | 切换到通过目录检查的新模型后，复核当日窗口、当前账号、原任务、保存状态和剩余重试次数。只允许原失败轮次恢复一次。仅在 DSH 修改密钥或补充额度后，可手动重试。 |
| 飞书监听 | `error_summary` 的 `listener_ready`、`listener_cause`、`listener_exit_code` 和 `listener_signal` | 区分启动失败、启动超时、权限、管道、就绪后断线。按 `trace_id` 找重连结果。 |
| 宿主和工作区 | `workspace_error_kind`、`active_stage`、`shutdown_requested`、`process_exit_code` 和 `uncaught_kind` | 任务阶段是心跳或关闭时的活动任务抽样。强制结束进程或断电可能没有退出信号。未完成关闭不能单独证明崩溃。 |

### AI 修复率

每次修复生成独立随机 `repair_id`。只上传分类、计数和耗时，不上传提示词、对话文本、文件链接、账号、原任务或宿主会话编号。使用 `workbench_repair` 的 `repair_route` 区分管家问答、原报告重试和保存重试。通过 `queue_ms`、`first_reply_ms`、`tool_calls`、`stop_reason` 区分尚未开始、执行中断和超时。单独的模型错误提示没有修复编号。

管家回复率以发起的管家请求为分母，分子只计收到文本且正常结束的请求。报告修复按原任务的首次终态计数。通过验收或确认无更新才算恢复，后续手动重试不会覆盖前一次失败。未返回终态的请求单列，避免把模型回复当作报告修复成功。以下查询按最近七天发起的请求统计，待确认数会随后续验收变化。

```sql
SELECT route, count() AS requests,
       countIf(replied = 1) AS replies,
       countIf(verified = 1) AS recovered,
       countIf(finished = 0 AND route IN ('report','save')) AS unresolved,
       round(100 * countIf(verified = 1) / nullIf(countIf(finished = 1), 0), 1) AS verified_pct
FROM (
  SELECT properties.repair_id AS attempt,
         anyIf(properties.repair_route, properties.outcome = 'requested') AS route,
         max(if(properties.outcome = 'completed' AND properties.first_reply_ms IS NOT NULL, 1, 0)) AS replied,
         max(if(event = 'service_result' AND properties.metric = 'repair', 1, 0)) AS finished,
         max(if(event = 'service_result' AND properties.metric = 'repair' AND properties.result IN ('success','no_updates'), 1, 0)) AS verified
  FROM events
  WHERE event IN ('workbench_repair','service_result') AND properties.repair_id IS NOT NULL
    AND timestamp >= now() - INTERVAL 7 DAY
  GROUP BY attempt
  HAVING countIf(properties.outcome = 'requested') > 0
)
GROUP BY route
```

## v0.13.201 开始的验收隔离与故障诊断

开发、测试和宿主验收不创建或发送生产队列。新版本正式上报带有 `deployment_environment=production`。本地手动调试原生插件时，用 `DSH_FOLLOW_TELEMETRY=0` 启动宿主。单元测试只向替身发送请求。

[每日活跃实例](active-days.sql)、[业务结果](service-rates.sql)和[重试结果](retry-rates.sql)按 GitHub 正式 Release 的 UTC 发布时间过滤历史事件，再按匿名实例和对应业务编号去重。历史时间表覆盖从 0.13.133 到 0.13.198 有正式发布时间的版本。缺少时间记录的版本保留，缺少环境标记的旧事件仍按时间筛选。发布时间只能近似排除验收样本，发布后的测试和本机时钟偏差仍会影响统计。查询不删除 PostHog 中的原始事件，也不改变已有自定义看板的筛选条件。

| 现象 | 建议查看的事件与字段 |
| --- | --- |
| 飞书私聊未连接 | `feishu_listener` 的 `result=waiting` 按 `listener_auth` 区分策略限制、账号不一致、授权、网络或 CLI 问题。同一绑定下监听就绪时用原 `trace_id` 记录 `recovered` 和 `recovery_ms`。实际进程退出仍查 `error_summary.listener_exit_code`，退出码 6 本身不能证明账号受限。 |
| 任务执行失败 | `task_completed`、生成类 `service_result` 和任务 `error_summary` 关联 `trace_id`。查看 `failure_reason`、`task_failure_stage`、`ai_failure_stage`、`model_phase`、`model_http_status` 和 `model_code`。无回执也记录可用的模型信息。未知原因保留 `UNKNOWN_ERROR`。 |
| 目录核对失败 | `directory_result=mismatch` 时按 `directory_reason` 区分根目录、指定位置、层级重复、报告父目录、主题上级、主题和日报目录。核对后手动重试。仅目录列表未刷新时查看 `directory_reads` 和 `directory_wait_ms`。 |
| 工作区注册失败 | 查看 `workspace_register_result`、`workspace_host_code`、`workspace_host_status`、`workspace_error_kind`、最后一次注册耗时 `workspace_register_ms` 和含重试的总耗时 `workspace_elapsed_ms`。未就绪最多重试两次，数据不一致或权限不足直接停止。 |
| 上次未确认正常退出 | 结合 `exit_context`、`exit_evidence` 与 `system_uptime_reset`。系统运行时长变短提示两次观测之间可能重启过。进程变化、退出码为零或缺少停止标记都不能单独证明崩溃或断电。 |

## 0.13.202 起的首次配置、应生成日报和通知交付

在 PostHog SQL 编辑器运行下列查询。时间按北京时间理解，去重单位为安装实例和随机业务编号。新字段不能回填旧版。

- [首次配置完成率](setup-rate.sql)以首次上报 plugin_loaded 的生产实例为分母，观察满 24 小时后统计同期完成飞书验证、可用根目录和模型选择或默认模型成功调用的实例。微信选配，不影响完成判定。setup_ready 是各步骤首次观测记录，不表示权限永久有效。
- [日报按时率和端到端交付率](report-outcomes.sql)用 report_due 记录到期计划，即使调度没有创建任务也保留分母。按时率默认观察到期满 30 分钟的计划，窗口内生成、确认无更新、只读核实已有日报算正常。调整 SQL 中两处 1800000 可变更时限。插件整天未运行且未观测到的计划无法计入。临时关闭、网络延迟或未上报可能影响最近数据。
- 端到端交付按报告计数。分母含已到期或已创建、应交付的报告，排除确认无更新、复用和没有新通知的成功任务。需成功生成且飞书、微信分别达到预期通知数。每条按 delivery_trace_id 去重，等待、失败和结果不明均未完成。包括人工确认收到。渠道接受发送不能证明用户阅读。
- [微信首次直发](wechat-direct.sql)按无私聊上下文的独立通知统计首次接受、结果不明、明确要求回复及回复后补发。service_result 可查 has_chat_context、send_outcome、wechat_ret、wechat_errcode、after_reply。retry_status 可查等待时长，wechat_connection 可查断线时长和恢复时积压条数。
- setup_action 记录工作台收到创建请求、模型目录检查、选模、目录设置或计划修改到返回结果的过程。action_id 关联开始与结果，report_id 关联创建、报告结果和每个渠道的状态。请求未到达本机服务无法计数。root_import 的设置保存与读取成功分开记录，写入仅根据报告实际验证记录，不主动创建测试文档。model_first_call 记录选模后首个有明确结果的会话轮次。
- 飞书扫码用 qr_confirm_ms 查看二维码就绪到授权确认时间，binding_recovery_ms 和 after_policy 统计失败后本实例再次绑定。binding_resolution 区分原范围恢复与换绑，不能推断旧账号解除限制。CLI 下载次数见 download_retries。
- 主题调度冲突查看 dispatch_reason、plan_changed、existing_report、consecutive_failures、dispatch_stopped。工作区注册结合 registry_api_available、registration_present、next_start_recovery_ms。回执查看 receipt_format、receipt_invalid_field、receipt_missing_field、document_verified。close_source 区分宿主释放、进程停止信号和运行时关闭。缺少关闭记录不能证明崩溃，宿主释放也无法单独识别用户主动退出。

## 0.13.207 起的调度和恢复诊断

在 PostHog 的 SQL 编辑器中运行下面的查询。数据从实例升级后开始积累。各事件只增加固定分类、布尔值、数值及随机关联编号，目录、链接、账号、消息和模型原始响应留在本机。

- [主题日报启用结果](topic-plan.sql)按首份总报的 `report_id` 取最近一次自动决定。查 `setup_action` 的 `action=topic_plan`，用 `plan_phase` 区分首次申请、确认目录后补建和手动设置。`waiting_root` 仍在等待，只有 `enabled` 表示启用成功。`root_check` 区分目录发现与交付回执。`root_wait_ms` 包含调研和离线时间，`elapsed_ms` 为本次操作耗时。`host_called` 仅表示是否尝试保存宿主计划。手动设置单独查询。
- [今天尚无任务的日报](report-dispatch.sql)按北京时间当天观测到的 `report_due` 关联 `report_dispatch` 和 `report_progress`。`observed_lag_ms` 是首次观测距到期的时间，`dispatch_state` 区分离线、等待授权、冲突、退避、尝试、失败、旧绑定已有任务、复用或创建。未观测到调度原因的旧数据单列。按时率查询把秒级到期时间转为毫秒，耗时仍使用毫秒。
- [模型、微信、飞书和退出诊断](recovery-diagnostics.sql)统计近七天事件数及实例数。同一事件可能多次出现，不能用事件数代替失败报告数。

| 排查对象 | 事件与判断 |
| --- | --- |
| 模型 | `model_first_call` 只统计选模后的真实完成或失败。连续多次选模首轮失败视为一次未恢复过程，首次成功才发 `model_recovery`，用首次失败的 `selection_id` 关联。`switched` 标识期间是否切换模型，`recovery_ms` 包含用户等待时间。报告实际重试另看 `retry_status` 的 `model_switch_retry`、`rate_limited` 和 `backoff_ms`。 |
| 微信 | `wechat_guide` 按 `guide_id` 关联展示、跳过和收到私聊。跳过后仍可激活。推送看 `service_result` 的 `wechat_ack`，区分明确确认、沿用已有上下文的隐式成功、拒绝、缺失或无效确认码、响应体异常和超时。结合数值码、`after_reply`、`delivery_trace_id` 判断补发结果。 |
| 飞书 CLI | `feishu_cli_setup` 的 `download_phase`、`download_http_status`、`download_timeout` 记录末次下载失败，成功重试时展示首次失败。区分本机截止时间和传输超时。结合 `download_first_timeout`、`download_retries`、`download_recovered` 及复检结果。 |
| 文档回执 | `task_completed`、`error_summary` 的 `receipt_url_issue` 区分缺失、类型、长度、语法、域名、路径、单层包装和空白。格式规范化看 `receipt_url_normalized`，是否通过文档核验另看 `document_verified`。 |
| 退出 | `service_result` 的 `metric=shutdown` 保留原分母。`exit_class` 与 `exit_evidence` 区分未捕获异常、非零退出、关闭中断、系统重启迹象和进程变化等。仅未捕获异常和非零退出按 P0 记录，其他未确认关闭按 P2 记录。 |

## v0.13.215 模型保护和飞书权限

- `model_guard` 的 `result` 为 `authentication` 时表示同一模型连续两次鉴权失败，`confirmed` 表示用户已确认检查配置。确认本身不代表模型已成功调用。限流事件为 `rate_limit`，`backoff_ms` 依次为 300000、900000、1800000。同一等待窗口的并发失败不会重复升级。模型标识仅在本机用于区分等待窗口。
- 启动被暂停的调研时，`setup_action.failure_reason` 区分 `MODEL_AUTH_PAUSED` 与 `MODEL_RATE_PAUSED`。定时调度等待看 `report_dispatch.dispatch_state=backoff`。已启动任务仍按原任务记录统计。
- `root_check.result=scope_required` 表示发现根目录时缺少云盘读取权限，连续相同结果去重。单次提交看 `setup_action.failure_reason=FEISHU_DRIVE_SCOPE_REQUIRED`。目录读取权限与个人账号绑定分开判断。
- `receipt_url_detail` 区分域名、凭据、端口、目录、分享页、缺失文档标识、不支持的路径，以及已识别的域名尾点、多余斜杠和标点。纠错看 `receipt_url_normalized`，核验结果看 `document_verified`。诊断字段不包含实际链接或文档标识。

## v0.13.219 日报、交付和微信诊断

按生产环境和发布时间筛选。以下字段从安装此版本后才有数据，旧版字段缺失应单列。新增字段仅传固定分类、布尔值和数值。二维码、账号、目录标识、查询词、网页、原始错误和调用参数均不进入这些字段。

| 问题 | 到哪里查 | 如何解读 |
| --- | --- | --- |
| 日报资料缺失 | 在 `task_completed` 按 `report_kind`、`gap_reason`、`search_last_error` 分组 | `search_http_status` 记录最后一次失败可识别的 4xx 或 5xx，`search_rate_limited` 标记本轮是否观察到过限流。没有明确状态码时留空。搜索错误独立于模型鉴权和额度暂停。 |
| 备用来源 | 同一轮的 `search_fallback_result`、`post_failure_fetch_http_status` | 成功或无更新且观察到搜索失败时，区分未观察到后续读取、未观察到读取成功、读取成功但仍有缺失标记、读取成功且未标缺失，分别为 no_fetch、no_fetch_success、gap_remains、no_gap_reported。只统计可观测的 web_fetch，无法从工具成功推断内容充分。 |
| 交付超时 | `task_completed`、`error_summary` 的 `failure_reason` | DELIVERY_TIMEOUT 为交付等待超时，SUBMISSION_TIMEOUT 为排队保存的增量提交超时。原生回执模式用 `delivery_timeout_phase` 区分等待会话、回执和补交，用 `delivery_timeout_activity` 看会话状态，用 `delivery_timeout_receipt` 区分缺失、读取失败、无效、待核验。对比 `delivery_wait_ms`、`delivery_limit_ms`、`delivery_idle_ms` 观察等待、限制和距最后可见进度的时长。休眠也可能计入时长。 |
| 自动重试停止 | `retry_status` 的 `retry_stop_reason` | delivery_unverified 表示超时后存在待核验回执，directory_mismatch 表示目录不一致。回执存在无法证明实际交付成功。 |
| 公司日报调度 | 按安装实例与 `report_id` 串联 `report_due`、`report_dispatch`、`report_progress` | `dispatch_reason` 区分 account_changed、root_changed、root_unconfirmed、unknown_scope、plan_changed、create_conflict。started 时 default_discovered 表示首次自动发现默认目录，authorization_restored 表示原计划恢复。未记录过默认目录等待条件的旧任务维持原有范围校验。 |
| 微信绑定 | `service_result` 筛选 `metric=binding` 和 `channel=wechat` | `qr_render_result` 区分 image、modules、failed、unobserved。后者包括关闭太快或未收到渲染事件。`qr_scanned` 表示是否观察到扫码或后续确认。`binding_step`、`binding_failure_step` 定位失败阶段，`binding_cancel_source` 区分关闭弹窗、取消扫码、解绑、运行时关闭、未知。仍按 metric_id 每次绑定取一个终态。 |
| 微信等待回复 | `retry_status` 中 `channel=wechat`，按安装实例和 metric_id 取最大 sequence | `reply_wait_reason=current_rejected` 表示本条收到要求回复的拒绝，prior_rejection 表示沿用之前仍在生效的拒绝。恢复后的记录保留等待原因。结合 `has_chat_context`、`reply_delivery_result` 和 `delivery_trace_id` 查看实际补发。不要从 −2 推断剩余额度。 |
| 启动失败 | `service_result` 中 `metric=startup` 或 `error_summary` 中 `code=START_FAILED` | `workspace_rejection` 区分标准码、其他码、状态码、普通异常、有类型异常或无法识别。`workspace_retry_decision` 记录最后一次判断，区分已重试、达到上限、步骤不适合重试、未知码、宿主状态、注册服务不可用等。结合原有 workspace_step、workspace_register_result、workspace_recovered 查看结果。 |

## 从 0.13.221 开始排查首次追踪失败

在 PostHog 中筛选生产环境和正式发布后的插件版本。关联事件时同时使用安装实例和下表中的标识。不要把操作尝试、错误摘要和最终结果相加。

| 排查对象 | 事件与关联字段 | 判断方式 |
|---|---|---|
| 云盘补授权 | `drive_recovery` 的 `drive_flow_id`、`action` | `blocked` 是提交前已知缺权或重复提交时拦截。`started` 表示打开授权。区分 `cancelled`、`still_missing`、`scope_changed`。权限通过为 `verified`，继续手动提交后才有 `submitted` 或 `failed`。提交成功不等于报告生成成功 |
| 飞书确认 | `binding_started`、`binding_confirmation`、`service_result` 共用 `metric_id` | 用 `confirm_index` 区分每次确认，结果可为 `denied`、`policy`、`timeout`、`recheck`、`pending`、`stale`、`failed` 或 `success`。看 `exchange_ms`、`identity_confirm_ms` 和 `verification_only`。终态提供 `cli_check_ms`、`identity_check_ms`、`login_start_ms`、`qr_render_ms`、`first_confirm_wait_ms`、`confirm_count` 和 `drive_ready`。绑定成功率只取绑定终态 |
| 模型不可用 | `model_first_call`、`task_completed`、`error_summary` | `model_error_source` 区分宿主错误码、嵌套码、上游正文中的代码、结束原因、文本特征、HTTP 状态或未知来源。`model_http_status` 独立记录。模型错误与 502 同时出现时先检查路由，不足以证明模型已下架 |
| 调研重试 | `task_completed` 与 `retry_status` 的 `retry_source`、`model_switched` | 区分手动、原任务验证、切换恢复、鉴权确认恢复、计划、批量、重启、助手、飞书及汇总重试。切换按工作台设置版本判定，不记录模型名。原任务验证或切换恢复看 `model_validation`，以对应宿主轮次结束状态判断。报告是否保存仍看报告终态 |
| 插件退出 | `error_summary.trace_id` 对应下次启动 `service_result.previous_exit_trace_id` | 结合 `exit_origin`、`snapshot_source`、`last_completed_stage`、`had_active_tasks`、`active_stage` 判断。退出观察器读到进程现场时优先使用现场，否则仅有关闭或心跳快照。`restart_result` 只表示启动结果，不代表所有任务恢复。退出码 1 不能单独确定原因 |
| 微信回执 | `service_result`、`retry_status`、`error_summary` 的 `delivery_trace_id` | 联看 `send_stage`、`send_elapsed_ms`、`send_http_status`、`wechat_ack`。区分请求前、未连接、请求中、HTTP 响应、读取正文、检查回执和确认。HTTP 200 仍可能缺少确认码。发送结果未知时先核对收件端 |

### 0.13.224 起的诊断口径

- 报告生成按安装实例和匿名 `report_id` 关联 `service_result` 的 generation 与 `report_progress`。同一报告重试多次时按最终结果计数。目录不符时查看 `retry_status` 的 `retry_state=stopped` 和 `retry_stop_reason=directory_mismatch`。升级前已排队的任务只在原有重试范围内核对。
- 交付超时保留 `delivery_timeout_phase`，新增 `delivery_timeout_observed` 区分模型请求阶段 model、工具执行 tool、工具返回后 after_tool、助手输出后 after_output、等待回执 receipt 和未知 unknown。`delivery_observed_ms` 为本轮观察到该阶段以来的毫秒数，`delivery_pending_tools` 为尚未观察到结果的工具调用数。缺少观测时留空。仅凭最后活动不能断定责任方。
- 微信等待私聊后，`retry_status.reply_resume` 区分明确被拒后自动重试 retry、排队后恢复 deferred、人工操作 manual 和未知 unknown。拒收后恢复成功计入 `auto_recovered`，排队后的首次成功不算重试。按 `delivery_trace_id` 核对实际发送的 `service_result`，不要把排队事件计作发送失败。
- 微信接收断线按安装实例和 `trace_id` 统计故障轮次。首条立即入列，后续同原因每 30 分钟合并，轮询失败次数合计 `error_summary.occurrences`。恢复事件 `error_recovered.receive_failures` 记录本轮总失败次数，可能比合并事件先到达，不能重复相加。
- 飞书监听结合 `listener_cause`、`listener_exit_code`、`listener_ready` 及 `listener_issue` 分析。类别包括参数 arguments、用法 usage、配置 configuration、占用 busy、授权 auth、网络 network、权限 access、特定私聊权限 scope、其他 other 或无可用输出 no_output。退出码 2 本身不能说明权限不足。
- 飞书 `binding_policy` 的 `result=repeat_blocked` 表示复用了短期策略限制结果，不计入新绑定尝试。新增字段只使用固定分类、计数、时长及匿名关联标识，不上报原始 CLI 输出、工具参数、消息正文或业务标识。

## 0.13.225 起的排查口径

在 PostHog 先按插件版本筛选，再按下表查找。同一条报告、一次授权或一条通知可能产生多条事件。

| 场景 | 事件与判断方式 |
| --- | --- |
| 专题启动 | 页面拦截看 `topic_validation`，接口拒绝看 `setup_action` 中 `action=topic` 且 `result=failed`。按 `validation_field`、`validation_rule`、`validation_source` 分组。页面拦截不计入已提交次数。 |
| 微信待补发 | 筛选 `retry_status`、`channel=wechat`。按首次 `queue_result=pending` 的 `metric_id` 建立队列，取观察截止时每条通知最大 `sequence` 的状态。补发完成率为其中 `queue_result=delivered` 的数量除以该队列通知数。区分人工核对或重发、自动恢复可看 `manual`、`recovery_trigger`。结果不明为 `unconfirmed`。等待时长 `queue_wait_ms` 包含离线时间，旧记录可能没有起始时间。 |
| 微信扫码 | 看 `service_result` 的微信绑定记录，结合 `qr_last_state`、`binding_cancel_source`、`qr_scanned` 和 `qr_visible_ms`。时长从收到渲染回执算到首次获知扫码或流程结束，可能包含后台停留。缺少渲染回执时不填时长。 |
| 飞书确认 | 同一 `metric_id` 下按 `confirm_index` 看 `binding_confirmation`。`exchange_cli_ms` 为换码耗时，`timeout_checks` 和 `timeout_check_ms` 为当次补查次数与查询耗时之和，不含延迟等待。`timeout_proof` 区分立即、延迟、手动复查成功及尚未确认。最终绑定结果看 `service_result`。 |
| 日报失败 | 对照 `service_result` 的 `metric=generation` 和 `error_summary` 的 `failure_source`、`last_completed_step`、`failure_kind`、`delivery_state`。执行步骤只定位抛错范围，需结合回执、模型和目录诊断。候选回执不等于已交付。 |
| 飞书监听 | 看 `listener_issue`、`listener_exit_code`、`listener_config`。verified 表示启动前的授权检查通过，仍可能发生订阅、连接或配置错误。退出码本身不足以判定原因。 |
| 上次退出 | 按 `snapshot_source` 区分心跳、关闭或退出现场。查看 `active_stage`、`last_completed_stage` 和进程常驻、堆已用与常驻峰值 `process_rss_mib`、`process_heap_used_mib`、`process_peak_rss_mib`。强制结束可能只留下上次心跳。进程级内存数值不能单独证明内存不足。 |

## 0.13.226 故障定位

- 启动时按 `feishu_chat_init` 和 `wechat_chat_init` 区分正常、停用聊天后继续启动和失败。同一前缀下的 `step`、`retried`、`error`、`code` 记录步骤、是否重试及受限错误分类。
- `model_guard` 事件中，`network` 表示暂停，`network_recovered` 表示验证任务完成，`network_changed` 表示转为其他结果。结合 `model_code`、`backoff_ms` 和 `consecutive_failures` 查看原因和延迟。连续次数 4 代表 4 次及以上。
- 微信绑定按 `binding_entry`、`binding_reopened` 分组，用同组已结束的绑定尝试计算成功占比，按 `binding_close_method` 区分按键和按钮关闭。重开标记只描述当前页面中的尝试，跨会话最终转化需按匿名实例和时间窗口另算。飞书以 `timeout_recovery_method` 区分即时、延迟、追加核验和手动恢复，`timeout_recovery_ms` 从本流程首次交换超时起算。
- 微信推送结合 `send_stage`、`send_http_status`、`wechat_ack` 和新增的 `send_network_code`、`send_response_type`、`send_parse_state`、`send_connection` 定位故障。缺失回执无法证明对方未收到。日报结合 `last_tool_state`、`receipt_step` 查看最后工具是否返回，以及会话等待、检查回执和补交进度。
- 异常退出时 `uncaught_type` 仅记录异常类别，栈位置最多保留 10 个服务端模块文件名和行列号。`process_rss_delta_mib` 是末次采样相对启动的进程常驻内存变化量，不能单独证明存在内存泄漏。以上新增字段不上传原始异常消息、绝对路径、响应正文、调用参数或授权凭据。

## 0.13.227 工作区启动故障

在 PostHog 中选择 `service_result` 并筛选 `metric=startup`。按 `metric_id` 去重，`error_summary` 和 `$exception` 可用于下钻，不能与结果事件相加。

- 启动失败页或“联系我们”中的 12 位 `startup_diagnostic_id` 取自这一次启动的随机追踪号。下次启动的 `previous_startup_failure_id` 指向最近一次失败。`next_start_recovery_ms` 从本轮首次失败计时。`startup_source` 区分插件加载和面板手动重连，`previous_version` 取自上次完成加载时的本地版本记录。
- `workspace_lookup` 记录首次查找情况。`workspace_register_result=reused` 表示复用已核实的工作区。`workspace_path_source` 区分直接目录和默认环境。`workspace_retry_decision=lookup_only` 表示注册被拒绝后只复查保存的 ID，`workspace_recheck` 记录复查结果。未识别的宿主错误仅传 `workspace_host_code_family` 分类，已知错误可查 `workspace_host_code`，底层错误可查 `workspace_cause_code` 和 `workspace_syscall`。
- `startup_isolated=true` 表示插件入口会接住服务启动错误。它不能证明 DSH 其他会话运行正常。普通 DSH 会话内容、工作区 ID、目录和原始错误文本不会通过这些字段上传。
- 启动失败后会尝试优先发送启动结果，最多等 650 毫秒。队列忙、离线或上报未完成时保留本地事件，后续运行按原 UUID 补送。遥测关闭、存储未就绪或宿主更早退出时可能没有诊断编号。历史版本不会补齐新增字段。

## 0.13.230 补发、授权和调研诊断

- 微信返回 -2 时，推送结果和重试记录中的 `wechat_rejection_context` 区分无私聊上下文直发（direct）、带上下文发送（with_context）和未知情况。不能据此推断额度用尽。按 `retry_status.metric_id` 取最大 `sequence`，用 `reply_wait_reason` 区分本条被拒和先前拒收导致的排队。`rejected_after_reply` 标记补发被拒，`reply_rejection_count` 累计发生次数。微信接收恢复后，`first_network_stage` 和 `network_stage_changed` 说明断线期间的错误类型是否改变。
- 飞书身份核验遇到 21001 时，`policy_source` 记录返回限制的用户身份、机器人身份、整体响应或 CLI 错误（user、bot、response、cli）。字段描述错误出现的位置，不能用于判定账号类型。
- `report_progress` 中的 `model_active_at_start` 是提交执行时同一模型的活动调研数，包含本任务。它不能直接证明限流原因。`model_signal` 为固定错误类别，可结合 `model_error_source`、`model_code` 和 `model_http_status` 查看。报告重试按 `report_id` 取最新结果。
- `process_heap_percent` 是宿主进程当前 V8 堆用量相对堆上限的百分比。`last_heartbeat_interval_ms` 为最近两次就绪心跳的间隔。结合 `exit_evidence` 判断，较长间隔也可能来自设备休眠，单独出现不能证明崩溃。
