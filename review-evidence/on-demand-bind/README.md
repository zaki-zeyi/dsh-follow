# 飞书按需绑定：同场景浏览器实拍

| 时点 | 实际浏览器截图 |
| --- | --- |
| 改动前：首页，无操作 | [Before](before.png) · 未绑定时直接进入应用扫码页，看不到工作台。 |
| 改动后：首页，无操作 | [After](after.png) · 未绑定时显示工作台和专题追踪入口，不自动弹出二维码。 |
| 改动后：点击「启动专题追踪」 | [按需绑定](after-action.png) · 在当前工作台弹出应用绑定。 |
| 改动后：应用登记及个人授权完成 | [恢复原操作](after-resume.png) · 自动打开刚才选择的专题追踪配置，不自动提交任务。 |

**场景与边界**：重新采集主线 `996f1a634880ff78853c9044aef7729268872aff` 原始 `dist` 的首屏，再采集提交 `c33d2afa50583bbcde20c4a34ae412dd861677f9` 的 0.13.66 构建。两次都打开隔离 native-host E2E 服务首页 `/`，浏览器全新上下文使用同一个未绑定、无应用、空闲登记 fixture。Chromium 149.0.7827.0，1440×1000 CSS 像素、DPR 1、浅色、减弱动效、简体中文、上海时区，浏览器时钟固定于 `2030-01-01T00:00:00Z`。截图来自实际 HTML、JS、CSS，未拼贴。应用仍须实际请求二维码；fixture 只返回纯文本 `INERT FIRST RUN FIXTURE` 的本地二维码，无账号、URL、设备码、CLI 安装或真实飞书写入。

**交互验证**：[浏览器用例](../../tests/e2e/first-run-gate.spec.mjs)核对未绑定时切换标签和轮询的实际请求、过期响应与取消、延迟的授权复核、原样恢复每周追踪、双击确认只写一次，以及本地模式直接打开公司向导。[两阶段绑定用例](../../tests/e2e/binding.spec.mjs)验证应用登记后仍需确认个人授权，最后打开专题追踪配置。

**复现**：在仓库根目录运行 `node scripts/e2e-server.mjs`（占用 3099）；在另一终端执行 `node tests/fixtures/capture-on-demand.mjs before` 或 `node tests/fixtures/capture-on-demand.mjs after`，分别对应基线和改动后构建。[采集脚本](../../tests/fixtures/capture-on-demand.mjs)等待实际渲染、字体和二维码解码，记录 Chromium 实际收到的资源字节的 Git blob ID。基线在第一次构建前采集；本次基线与历史 After 的 SHA-256 相同，但来自新的浏览器截图，没有复制旧图片或改动旧证据。要在主线复核，从本次改动取采集脚本到同目录，保持主线现成的 `dist` 不变。

| 浏览器收到的资源（Git blob ID） | Before · 0.13.65 | After · 0.13.66 |
| --- | --- | --- |
| HTML | `c753ffa12c46e20fb2086b8393ef9553799b8765` | `8f7b3667a4e1e0fc96aff3ebd0cd85b1dee30b4e` |
| JS | `6feb2d2a47e6fb8e88f89b85535e47b54e0c35e6` | `97fd93c5388a554951fb1d253688b44ea28a60d5` |
| CSS | `17e22436cdf0ff09e470fac930cd335bb3bb08f7` | `49be431df189253a7d860b5b893908ce6674ab55` |

| 原始视口 PNG（均为 1440×1000） | SHA-256 |
| --- | --- |
| [Before](before.png) | `a21751726db9001a6164be7b71424fe81178031a4484e4b71ac471fbb828d043` |
| [After](after.png) | `a38767d18c4b63c84a2b43165eacdd6210019e0886d8f7d5746d4ff82be3c685` |
| [绑定弹窗](after-action.png) | `daee6d6f832cfb9ffe44a1dbf54ee9e5e42b0e78895a5b4e6019f135690950c0` |
| [授权后恢复](after-resume.png) | `e6485328e36be15502004454ea3dad65c2ca3cfa141b0ef6128817b802de1041` |
