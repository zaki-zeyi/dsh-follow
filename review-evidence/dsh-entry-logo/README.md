# DSH 侧栏入口 Logo：前后实拍

| 场景 | 实拍 | DSH「资讯追踪平台」入口 | 工作台标题旁 |
| --- | --- | --- | --- |
| **Before** · `6cf1ee0a255936d16a5ad67c4109f2b2ca7ef0a9`（v0.13.80） | [截图](before.png) | 通用图标 `▤` | 原有蓝色 Logo |
| **After** · 基于同一提交的 v0.13.81 改动（宿主客户端 blob `abd6ea5f10a187255a9c86635b64d7f9bc478f91`） | [截图](after.png) | 黑白放大镜鲸尾 Logo | 同一蓝色 Logo |

用 [宿主实拍脚本](../../tests/fixtures/capture-dsh-entry-logo.mjs) 分别启动 DSH 0.2.1-rc.3 的临时配置，加载实际插件并点击原生入口。浏览器均为 Chromium 149.0.7827.0、1440×900、DPR 1、简体中文、浅色主题；截图截取相同左上区域。使用空的验收配置和演示工作台，不使用真实账号、会话或飞书数据。

实拍同时验证原生入口可点击、工作台加载成功，以及两次浏览器实际加载的工作台 Logo 字节一致。客户端 blob、图片哈希及采集设置见 [Before 记录](before.json) 和 [After 记录](after.json)。
