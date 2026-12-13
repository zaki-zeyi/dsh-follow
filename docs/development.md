# 开发与验证

## 本地开发

需要 Node.js ≥22.13。

```bash
npm ci
npm run dev
```

开发界面访问终端显示的 Vite 地址。默认运行离线流程演示，不检索真实资料或写入飞书；演示任务只验证表单和任务流。真实调研必须在 DSH 插件宿主中执行，使用宿主已配置的模型和工具。

```bash
npm run acceptance
npm run test:native-host
npm run plugin:pack
```

`acceptance` 包含构建、业务/API 回归与浏览器验收。`test:native-host` 启动隔离的真实 DSH 宿主，模型和飞书交付使用本机测试夹具，不调用外部模型或修改真实飞书文档。

构建后，可用 `DSH_CLI_PATH=/path/to/dsh/lib/bin.js node scripts/native-host-acceptance.mjs --wechat-workspace-browser` 验证原生「微信会话」入组及两端续聊。此场景只使用合成微信与模型消息，无需真实扫码。

## 云端 CI 与发布

开发源码位于 `main`；`release` 与 `main` 共享历史，由源码目录（不含 `.github`）叠加经 CI 验证的预构建安装产物，安装包按 `files` 限定产品代码、页面、文档和运行期脚本。

CI 在 [GitHub Actions](https://github.com/zaki-zeyi/dsh-follow/actions) 的 Windows、macOS 云端环境中执行，不依赖开发者电脑开机：

- [平台验收工作流](../.github/workflows/acceptance.yml)：代码提交与 PR 触发构建、业务测试、浏览器及安装验收。
- [正式发布工作流](../.github/workflows/release.yml)：`main` 每次更新自动验证安装包与宿主更新链路，通过后发布版本包及更新清单。PR 必过检查确保更新包含新版本号和发布说明。

官方更新使用启用 Release immutability 后发布的不可变正式版本，保留已发布版本及其安装包。[仓库规则](../AGENTS.md)要求核对云端 Release 与 npm 发布结果。

## 验证边界

自动测试验证配置持久化、宿主会话、交付回执、公司/友商报告索引、错误恢复与界面交互。真实扫码授权、企业审批、付费信源可访问性和实际调研内容质量需要真实环境验收。Agent 声称完成时须交付公司或友商报告的真实飞书链接；平台校验回执结构、来源范围及链接稳定性，不逐条审计远端事实。条目级合并、图表和文档内高亮由 Agent 执行。

参见[安装与发布](plugin-install.md#维护者发布)、[架构说明](architecture.md)和[验收记录](acceptance-report.md)。
