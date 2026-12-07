# 首次进入：同场景浏览器实拍

| 首屏 | 实际表现 |
| --- | --- |
| [改动前](before.png) | 未绑定，仍可看到专题追踪、研究空间导航和业务操作；没有二维码。 |
| [改动后](after.png) | 同一未绑定身份，未点击任何按钮即出现应用绑定二维码；未挂载业务工作台。 |

**场景**：用 Chromium 149.0.7827.0 的全新浏览器上下文打开同一 E2E 服务首页 `/`。两次都是 1440×1000 CSS 像素、DPR 1、浅色、简体中文、上海时区。使用原项目实际 `dist` 的 HTML、JS、CSS 和隔离的 native-host E2E 服务，不是设计稿、截图拼贴或模拟页面。浏览器端 fixture 提供未绑定、应用未配置、登记空闲的响应；只有在应用实际发起登记请求时才提供[测试二维码](../../tests/fixtures/inert-first-run-qr.png)。该二维码内容是纯文本 `INERT FIRST RUN FIXTURE`，不含 URL、设备码或凭据，也不涉及真实扫码、安装或飞书写入。

**复现**：在对应构建版本运行 `node scripts/e2e-server.mjs`，再运行 `node tests/fixtures/capture-first-run.mjs before` 或 `node tests/fixtures/capture-first-run.mjs after`。[采集脚本](../../tests/fixtures/capture-first-run.mjs)在实际渲染、字体加载和图片解码后截取视口并输出服务所发各资源的 Git blob ID。基线先于工作树构建采集。

| 浏览器实际加载的资源（Git blob） | 改动前 | 改动后 |
| --- | --- | --- |
| HTML | `5be435344c3d6c90de1de2a84fbc255d2ebc3cfe` | `c753ffa12c46e20fb2086b8393ef9553799b8765` |
| JS | `a8d5806563f96b0fca47567872789c8d86f8301b` | `6feb2d2a47e6fb8e88f89b85535e47b54e0c35e6` |
| CSS | `b21b1d06bd6c56391ac6829024fe76f9c60ffe72` | `17e22436cdf0ff09e470fac930cd335bb3bb08f7` |

基线提交：`0285f66ea0b65a494767bbe229f20ec6ade9b5f1`。改动后截图取自基于该提交的工作树构建；以上以实际加载的字节标识版本，不冒用尚未创建的提交 ID。

截图 SHA-256：

- Before：`e3583f46f95783f17c5e6c8942013c3034a064dfa035d8c8cbaef44af4db0e95`
- After：`a21751726db9001a6164be7b71424fe81178031a4484e4b71ac471fbb828d043`
