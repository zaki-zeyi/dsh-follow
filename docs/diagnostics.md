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

- `active_day` 按北京时间每天去重。按日、周、月去重配置 ID。`service_day` 表示当天首次计划任务完整交付成功，不代表用户已阅读。
- `plugin_loaded` 是配置启用，`plugin_updated` 表示观察到版本变化。首次归档以 `first_report_saved` 为准。版本分布以统计期内配置最后一次可见版本为准。
- `feature_used` 统计成功受理的手动操作或有效私聊。`task_completed` 以任务尝试为单位，`result` 分为 success、failed、interrupted。成功率用成功数除以完成尝试数。模块、平台、版本的任务失败率只使用 `task_completed` 作为分母和分子。
- `error_summary` 覆盖业务故障和程序异常。P0 为运行或存储故障，P1 为核心交付失败，P2 为局部功能故障，P3 为可重试问题。受影响配置按有 `trace_id` 的摘要去重。恢复事件只用于能关联的重试流程。没有相应的开始或完成信号时，恢复率不可用。
- 配置标识不等同于用户身份。宿主未暴露版本时 `dsh_version` 为 unknown。不是所有业务失败都包含异常对象、第三方码或 HTTP 状态。

## v0.13.144 起的诊断字段

| 排查目标 | 先看哪些字段 |
| --- | --- |
| 保存反复重试 | 用 `trace_id` 跟踪单个保存作业，`task_trace_id` 关联调研任务。先看 `save_role` 和 `save_step`，再查 `failure_reason`、`vendor_code`。`status_source=workbench` 表示工作台生成的状态码，仅凭 `http_status` 无法确定飞书服务异常。 |
| 保存卡在哪一步 | `draft_verify` 是草稿核验，`create_check` 是创建后查找，`fetch` 是读取，`revision_check` 是版本检查，`facts_verify`、`report_verify`、`index_verify` 分别核验事实与来源、正文和索引。 |
| 模型与交付 | `turn_end` 是宿主轮次结果，`model_code` 仅保留已知错误类别。正常结束但没有有效交付时看 `supplement_count`。不采集自定义模型名、原始报错或内容。 |
| 绑定与监听 | `operation` 区分扫码、授权确认、监听启动、连接中断、微信连接和轮询。绑定或注册接口的 409 记录为 `FEISHU_CONFLICT`，后台核验未通过时看 `background_verify`。 |
| 恢复情况 | `retry_state` 区分等待、暂停、耗尽和恢复。`next_retry_ms` 是首次样本预计等待时间，`retry_count` 是窗口内最高计数。`retry_failed` 表示一次重试失败，`retry_exhausted` 表示日报自动重试或原会话补交达到上限。`error_recovered.recovery_ms` 是从首次观测故障到恢复的毫秒数。 |

保存作业分开聚合，错误仍按 `occurrences` 求和。恢复事件可能先于延迟上报的摘要到达。新旧版本错误指纹可能不同，跨版本按模块、步骤和错误码比较。连接重建只说明通道恢复，不能证明此前消息已送达。微信近期消息编号仅按绑定加盐后保存在本机，不进入诊断数据。
