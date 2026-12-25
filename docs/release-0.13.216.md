# 0.13.216 · 自愿分享本次调研需求

启动公司追踪或主题追踪时，可选择将本次表单内容发送至开发者的 PostHog 美国区，用于了解调研需求。默认不勾选，不影响追踪和报告生成。涉及个人信息或商业机密时请勿分享。

- 事件 `tracking_request_shared` 按提交次数统计，每次使用独立随机标识，不用于用户去重。类型为 `tracking_type`，插件版本为 `research_version`。
- 公司追踪包含 `companies` 和 `dimensions`，主题追踪包含 `research_direction`。两者均包含 `sources` 和 `requirements`。命中常见凭据、联系方式或链接特征的字段或列表项替换为 `[redacted]`，无法识别所有敏感信息。
- 只在界面主动勾选且创建新任务后尝试发送一次。不上传任务 Prompt、报告、附件或历史数据，不写入埋点重试队列。定时运行、自动重试和消息渠道不采集。沿用 DO_NOT_TRACK=1 和 DSH_FOLLOW_TELEMETRY=0 停用设置。
