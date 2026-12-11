# 已报告插件问题：工作台实拍

Before 为 `5a525beb440d7e4c4ceb5bcef500e7480cb24aa6`（临时 detached worktree）；After 为包含两项修复的工作树。两个版本分别用 Vite 构建到 `/tmp`，由各自真实的 `startRuntime` 以原生模式提供前端与 API。每次运行均使用仅监听 `127.0.0.1` 的临时端口和独立空白 SQLite。所有截图均用同一 Chromium 149.0.7827.0，1440×900、1×、浅色、简体中文，未替换业务请求或改写页面，也未使用用户的 DSH 界面。

## 飞书：联网核验超时，但已有可用的本机授权

| 相同操作 | Before | After |
| --- | --- | --- |
| 打开「全量信息」，等待启动检查完成 | [仅显示访客预览和「绑定飞书」](feishu-startup-before.png) | [显示已绑定及本机凭据提示，说明飞书操作仍需联网](feishu-startup-after.png) |
| 点击「启动公司追踪」 | [「无法确认飞书绑定」，只能重新检查](feishu-start-tracking-before.png) | [直接打开调研配置，无需扫码](feishu-start-tracking-after.png) |

对两个版本的真实 `FeishuBinding` 注入相同的 `run` 夹具：同一测试 profile 的 `auth status --json --verify` 返回进程超时（用模拟的 `SIGTERM` 缩短等待），不带 `--verify` 时返回匹配测试应用和账号的 `ready`、`tokenStatus: valid` 及所需权限。实际启动请求 `GET /api/feishu-binding` 在 Before 仅尝试 15 秒预算的联网核验，得到 `bound: false`、`TIMEOUT`；After 尝试 30 秒预算的联网核验，再以 5 秒预算检查同一 profile 的本机状态，得到 `bound: true`、`verifyDeferred: true`，并未判定联网成功。没有发出飞书绑定写请求，未使用实际账号、令牌、文档、模型或联网飞书服务。

### 已绑定用户保存「每日追踪」

| 相同操作 | Before | After |
| --- | --- | --- |
| 打开「设置每日追踪」，选「后摩智能」，将时间设为 22:15 并点击「保存」 | [保存失败，显示无法检查飞书授权](feishu-daily-schedule-before.png) | [保存成功；重新打开后显示已启用及下次执行时间](feishu-daily-schedule-after.png) |

本组在两个版本启动时均模拟正常联网核验，确认界面显示已绑定；只在点击「保存」前切换到同一超时夹具。实际 `PUT /api/briefings/schedule` 在 Before 返回 HTTP 428、未登记计划；After 返回 HTTP 200，创建一条假宿主 Schedule 记录。重新读取实际 API 并打开原弹窗确认计划已启用、时间已保存；未触发定时任务。

## 原生会话：已登记工作区被删除后启动调研

| 相同操作 | Before | After |
| --- | --- | --- |
| 启动公司追踪，勾选「后摩智能」，点击「启动」，查看任务详情 | [失败：`workspace not found`](workspace-report-before.png) | [已完成，已分配原生会话](workspace-report-after.png) |

飞书 CLI 夹具在本组返回正常的联网核验结果，以隔离工作区问题。使用仓库的 [假宿主](../../tests/fixtures/fake-native-host.mjs)，在点击「启动」前从宿主注册表删除 `workspace-1`，但保留目录及应用保存的工作区 ID。不重启插件。两次提交均返回 HTTP 202；Before 实际向 `workspace-1` 创建会话，宿主返回 `workspace/not-found`。After 实际在原目录重新登记 `workspace-2`，持久化新 ID，并创建且绑定唯一的新会话。完成状态由与 [E2E 服务](../../scripts/e2e-server.mjs) 同型的本地模拟交付回执驱动；没有生成真实报告、上传飞书文档或连接真实宿主。保留旧会话与并发重登记的边界由 [工作区测试](../../tests/native-workspace.test.mjs) 覆盖。
