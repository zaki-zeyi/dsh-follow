# 工作台侧栏：同场景实拍

| 场景 | 实拍 | 侧栏宽度 | Star 下缘至「研究空间」标签盒的间距 |
| --- | --- | ---: | ---: |
| Before · `fb4f4ef46f8e62aebd330577321db532922e7224`（0.13.77） | [before.png](before.png) | 228 px | 17 px |
| After · 本 PR 的 0.13.78 构建 | [after.png](after.png) | 200 px | 36 px（2 × 18 px） |

两张均从[隔离工作台服务](../../scripts/e2e-server.mjs)的「主题追踪」首页实拍：Chromium 149.0.7827.0、1440×900 CSS px、DPR 1、浅色主题、简体中文、无弹窗、合成绑定账号、无真实飞书数据。浏览器固定同一日期。Before 使用基线提交中已构建的 `dist`，After 使用 `npm run build` 构建后的 `dist`。此基线窗口中旧标题没有换行；对照展示的是标题缩短、侧栏收窄和留白变化。

浏览器加载产物的 Git blob ID：

| 资源 | Before | After |
| --- | --- | --- |
| HTML | `b81fb73c32a5ef2e9ff7632129d18cb8b6e94b31` | `64a9a6acf40d8f9290f18e5fc17ea49073af17e9` |
| CSS | `35923e8a26bde99de4cd8004ea01e193f726aad7` | `1dd108556d15c58b39078c234d8cb78b88f00933` |
| JS | `6459825ab48155622c5e8a3612f49319bf5d9bf0` | `38d86d3834ece3b108af92c6baea352b3123b875` |
