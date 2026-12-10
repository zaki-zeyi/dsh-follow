# 蓝色放大镜鲸鱼 Logo：修复前后实拍

| DSH 宿主主题 | Before · v0.13.86 | After · v0.13.87 |
| --- | --- | --- |
| 浅色 | [before.png](before.png) | [after.png](after.png) |
| 深色 | [before-dark.png](before-dark.png) | [after-dark.png](after-dark.png) |

左侧「资讯追踪平台」为 DSH 宿主原生入口，右侧「资讯追踪」为嵌入的实际工作台。修复后两处均显示用户提供的新鲸鱼图案：原生入口使用当前前景色和灰度遮罩，随宿主切换深浅；工作台保留蓝色（`#4276E6`），不会随宿主切换为深色背景。逐像素比较，两组截图仅两处 Logo 有变化：浅色组入口 187 像素、工作台 325 像素；深色组入口 186 像素、工作台 325 像素。

## 采集设置

沿用[原生 DSH 采集 fixture](../../tests/fixtures/capture-dsh-entry-logo.mjs)的做法：以 `--expose-internals` 启动 DSH 0.2.1-rc.3，通过隔离 profile 在回环地址加载插件，打开相同的演示工作台首页（「主题追踪」）。仅使用合成的本地模型配置，不使用真实账户、模型或飞书数据，浏览器只允许回环请求。两组均用 Chromium 149.0.7827.0、1440×900、DPR 1、简体中文、减少动画；从窗口左上角 `(0, 0)` 直接裁切为 520×290，没有修改截图像素。

## 版本与构建标识

**Before**：`00db4f85109bd98f9fe6394cebd838337a95f47d` 的 v0.13.86 归档构建。**After**：基于同一版本基线的 v0.13.87 工作树构建，采集时尚未提交，以以下构建及资源 SHA-256 标识。

```text
Before
572cecfbfb7eca23178350c5191ff0a0e8affcd507a4da8efa201d4c705187bf  dist/assets/index-BLpUJGJ3.js
6b9dc5103fa6be04fe2aeb9591b63c9f70c7972c55c32d7bfa13bf195e7d8706  plugin/client.js
78f3e2e91cf5d175c74c3975d60c76570438928252861916d9a334e0f363b119  宿主的内联 WebP 遮罩
a99d5fa9e06c0cbc8f7dfe724600628df155c735f0972d6a547420c6ed26e01b  浏览器加载的 workbench-logo-BzNdQXjp.png

After
1e6606339ca17c871a43fabde595bf19b063bcaa2405a5ea59131329077a57f3  dist/assets/index-BZ45KfcR.js
1a1489cedd2049edc96c5551dcd59ac049088d1e12aad70832f6a33a82af1849  plugin/client.js
20efebca170283632a74c10f67be7d148d07e9ce722090464996c86f622e869b  宿主的内联 WebP 遮罩
3b30d003f7f6ff2c5f6b63611e4a93c9409da0f9646b965cbeec43ed9e22e25e  浏览器加载的 workbench-logo-DGFpkLdD.png

Before / After（相同样式包）
10ae8db95f584ac01c67524c4c69bf894a944d87cecccdae13f02f0048f09e7d  dist/assets/index-C30X2oNa.css
```
