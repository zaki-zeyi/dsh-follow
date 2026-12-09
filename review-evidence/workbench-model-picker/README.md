# 工作台模型选择：同场景浏览器截图

| 场景 | 证据 |
| --- | --- |
| Before · 首页，未打开弹窗 | [before.png](before.png) · 顶栏没有模型选择入口 |
| After · 同一首页，未打开弹窗 | [after.png](after.png) · 顶栏新增「请选择模型」，其他入口仍可见 |
| After · 从顶栏打开「选择模型」 | [after-dialog.png](after-dialog.png) · 弹窗说明作用范围，显示模型字段和应用按钮 |

Before 为 `328a79a83be3054498457a0a82a487fb00d72974`（0.13.74），在重新构建前从该提交原有的 `dist` 实拍。After 为基于同一提交、含工作台模型选择改动的 0.13.76 工作树构建；实际产物以所加载资源的 Git blob ID 标识。两次均使用该基线已包含的新工作台标志。两次均访问隔离的 [native E2E 服务](../../scripts/e2e-server.mjs)上的资讯追踪平台首页 `/`，加载实际 HTML、JS、CSS；不是 DSH 外壳的模型选择器，也不是模拟页面。服务使用临时数据目录、测试宿主和绑定夹具，不访问真实模型或飞书账号。After 采集打开弹窗后，确认模型字段已启用、提供测试目录中的至少两个分组选项，并可见「应用模型」；截图未展开浏览器原生下拉菜单。两次首页均显示同一日报日期 `2026-12-09`（Asia/Shanghai）。

同场景使用 Chromium 149.0.7827.0、新浏览器上下文、1440×1000 CSS 像素、DPR 1、浅色、简体中文、Asia/Shanghai、减弱动效。等待工作台和字体加载，截取完整视口，不拼贴。

## 复现

在各自对应仓库快照中，安装锁定依赖（`npm ci --ignore-scripts`）和 Playwright Chromium（如缺少，执行 `npx playwright install chromium`）。使用同一份[采集脚本](../../tests/fixtures/capture-workbench-model-picker.mjs)：

```sh
# 从未重新构建的基线 dist 采集（需在基线工作区配置采集脚本和 E2E_TEST_PORT 支持）
node tests/fixtures/capture-workbench-model-picker.mjs before
# 从改动后的 dist 采集闭合和打开状态
npm run build
node tests/fixtures/capture-workbench-model-picker.mjs after
```

采集脚本通过 `E2E_TEST_PORT` 在临时本地端口自行启动和停止 E2E 服务，不占用常规测试端口。默认使用上述基线，也可用 `WORKBENCH_CAPTURE_BASE` 指定已存在于本地的提交或引用。脚本输出视口 PNG 的 SHA-256 与实际加载资源的 Git blob ID，并将 Before 加载的 HTML、JS、CSS 与基线记录校验。

| 浏览器加载资源（Git blob ID） | Before · 0.13.74 | After · 0.13.76 |
| --- | --- | --- |
| HTML | `e6fb7dae0cac00cd7d4126a1f60901aade8989bd` | `157d49daaab1421fe023fb189078841735867269` |
| JS | `637f5e38410b06c70c548de4b154f57a6e0955d9` | `4d09e9a613e526974d8aa61dde1bbaf5885768da` |
| CSS | `3bf1a04e9b83c6cf67df7c769540430b436e8dc8` | `2d4be81c665b9bbf221eca586fae0b4308b7a938` |

| 视口截图 | SHA-256 |
| --- | --- |
| [Before](before.png) | `868e63b48cd1ab1a053737d1ef86a49df32b3ccca24d8b083896c04f5d7af981` |
| [After · 首页](after.png) | `14c7b3323d155dc05f7de49e69dde51bae79846e553861a87e9f75f5e1f67a97` |
| [After · 弹窗](after-dialog.png) | `154301bbed604a3749a70dfadb99f2292a320cda1d74f9c7d5c942b8187e74a5` |
