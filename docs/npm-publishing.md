# npm 发布与安装

本说明仅适用于 `codex/npm-update-development` 开发分支。`main` 保留官方 Git 更新，不执行 npm 包发布；开发分支未经用户明确要求不合入主分支。

公开包为 `@advance-lion/dsh-industry-research`，使用 npm 组织 `advance-lion` 的作用域。根清单继续保留 Git 包名和 `private: true`；`npmInstallationManifest()` 生成独立可发布清单，移除 private 并配置 public。两个渠道使用相同代码、版本和业务数据目录。早期 `@hhh!!/dsh-industry-research` 包名中的感叹号不被 DSH 0.2.2-rc.5 的安装解析器接受，因此官方安装使用新包名。

运行 `npm run plugin:pack` 会生成 Git TGZ/ZIP 与 npm TGZ。npm 包的 Cordis 行 id 仍为 `dsh-industry-research`，模块引用和客户端模块 id 使用 npm 包名。不要在同一个 Profile 同时安装两个渠道；切换渠道时通过 DSH 官方管理器移除旧包再安装新包，保留原行配置及 `.dsh/industry-research` 数据，不直接修改 Profile 清单。

## 首次发布

首次 npm 发布须使用已通过 Windows/macOS CI 的正式发布 TGZ。取得对应源码提交和 `artifacts/plugin-release.json` 后执行 `node scripts/publish-npm.mjs`，在 npm 网页完成账户安全验证。脚本核对源码提交、版本、SHA256、SHA512 integrity，并在发布后再次核对 npm registry。

在 npm 包 Settings / Trusted Publisher 添加 GitHub Actions：owner 为 `zaki-zeyi`，repository 为 `dsh-industry-research`，workflow filename 为 `release.yml`，允许直接 `npm publish`。工作流只在 main 发布，使用 GitHub 托管 runner、Node 24 和 `id-token: write`，无需 npm token。

## 后续更新

每次修改递增版本并新增发布说明，通过 PR 的 Windows/macOS 验收后合入 main。Release 工作流依次完成构建验收、GitHub Release、npm 发布和插件索引同步。npm 作业发布经过验收的原始 TGZ，不在发布阶段重打包。

同版本重跑时，如 registry 上的 integrity 与 CI 包相同则跳过发布；不一致则拒绝覆盖。索引只列出已经存在且摘要匹配的 npm 版本。main 保护导致索引提交受阻时，仍通过单独索引 PR 合入后重跑，不绕过保护。

## 更新机制

Windows 桌面验收在启用本机 CDP 后运行 `node scripts/desktop-official-update-acceptance.mjs http://127.0.0.1:<调试端口> <目标版本> <记录名称> registry`。脚本通过官方详情页扩展按钮触发更新，核对实际运行版本、来源、健康回执、进程身份和公司列表摘要；省略最后一个参数时仍验收 Git 更新。

验收 DSH 自带的详情页按钮使用 `node scripts/desktop-native-npm-update-acceptance.mjs http://127.0.0.1:<调试端口> <目标版本>`。脚本先确认工作台扩展按钮也能查到新版，再点击带 DSH 原生标识的更新按钮，通过宿主确认弹窗完成升级；以宿主结果和新版健康状态核验生效，不将扩展服务的旧操作记录当成本次结果。

npm 安装调用 DSH 的 `listVersions`，只在工作台自有按钮中推荐标记为 latest 的正式、未废弃、兼容的 bundle；调用 `updateBundle(name, version, { registry, requestId })`。Git 安装继续校验不可变 Release，并通过相同官方接口传入固定提交 spec。npm 更新不依赖 GitHub 查询。

检查、下载需要联网。安装切换、失败恢复及热重载由 DSH 管理器控制，网络恢复和离线可用性遵循宿主行为；不承诺断网完成官方更新或恢复。宿主返回 restart-required 时如实提示，返回 applied 时仍等待工作台新版健康回执。
