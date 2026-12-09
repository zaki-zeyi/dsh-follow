# 工作台模型选择：推理等级

匹配场景：资讯追踪 → 公司追踪 → 全量信息（`/?view=library`）。打开「选择模型」，在 DeepSeek 分组中选择 **DeepSeek Pro**，不点击「应用模型」。截图均为实际应用的完整浏览器视口，未拼贴。

## Before · 0.13.79

[截图](before.png) · [目录响应与资源指纹](before.json)

浏览器加载了提交 `2017d6c9cb202d267da0c1a0afdcc05d27994995` 已跟踪的原始构建。采集前后都检查了 HEAD 与构建目录；浏览器实际收到的 HTML、JavaScript 和 CSS 分别按 Git blob ID 与基线逐个匹配。基线服务不输出推理元数据，因此 Playwright 只在 `/api/workbench-model?catalog=true` 的响应中补上 DeepSeek Pro 的 `低` / `高`（模型默认 `high`）。未修改页面、脚本或样式。基线在收到这些数据后仍只显示「模型」字段。

## After · 0.13.80

[匹配截图：DeepSeek Pro](after.png) · [对照截图：DeepSeek Flash](after-flash.png) · [目录响应与资源指纹](after.json)

After 使用同一合成目录，经改动后的服务原样返回，不再覆盖接口响应。采集脚本验证浏览器收到的目录与 Before 完全一致。选择 DeepSeek Pro 后，在「模型」下方显示「推理等级」，初始为「模型默认」；浏览器 DOM 验证另有「低」「高」两个选项。截图未展开原生下拉菜单。切换为没有推理元数据的 DeepSeek Flash 时，整个推理等级字段消失。两次采集均未应用模型，弹窗中的「应用模型」按钮可用。

| 浏览器接收的资源（Git blob ID） | Before | After |
| --- | --- | --- |
| HTML | `64a9a6acf40d8f9290f18e5fc17ea49073af17e9` | `bcc06a3bd5f93c1768630caeed07960ef2ed581e` |
| JavaScript | `38d86d3834ece3b108af92c6baea352b3123b875` | `a33b7c57948fd130a9b317327184f320881e602a` |
| CSS（未改动） | `1dd108556d15c58b39078c234d8cb78b88f00933` | `1dd108556d15c58b39078c234d8cb78b88f00933` |

资源路径及每一张截图的 SHA-256 见对应的 [Before JSON](before.json) 与 [After JSON](after.json)。

## 采集环境与复现

两次使用同一套 Chromium 149.0.7827.0（新浏览器上下文，1440×1000 CSS 像素、DPR 1、浅色、简体中文、Asia/Shanghai、减弱动效）。浏览器时间固定，等待字体加载后截图。由 [采集脚本](../../tests/fixtures/capture-workbench-reasoning.mjs)在独立的环回临时端口启动 [原生宿主 E2E 夹具](../../scripts/e2e-server.mjs)，只使用合成模型目录、临时数据目录和测试绑定，不连接真实模型、飞书或 DSH 用户配置。采集过程不会重新构建，也不发送「应用模型」请求。

```sh
# 在指定基线提交上，保留原始 dist，复制采集脚本到相同路径后运行：
node tests/fixtures/capture-workbench-reasoning.mjs before

# 将 Before 截图和 JSON 证据带到改动工作区；准备好该工作区的构建产物后运行：
node tests/fixtures/capture-workbench-reasoning.mjs after
```
