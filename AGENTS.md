# 仓库协作规则

## 每次更新都发布 Release

- 更新合入 `main` 后，必须由 `.github/workflows/release.yml` 自动构建、验证并发布 GitHub Release；只提交或合并代码不算发布完成。
- 普通代码、界面、配置及文档更新均触发发布。只有机器生成的 `dsh-plugin-index.json` 单独更新不另发版本，防止循环发布。
- 每次提交更新时，自动同步递增 `package.json`、`package-lock.json` 的补丁版本，并新增 `docs/release-<版本>.md`；用户明确指定更高版本时使用该版本。版本必须高于所有已发布或被安装标签占用的版本。已有人工发布说明必须保留。
- `main` 受分支保护，必须通过 PR 和 Windows/macOS 两项验收合入，不直接推送或绕过保护。必过验收中的 `check-release-version.mjs` 会拦截漏升版本、锁文件版本不一致和缺失发布说明的更新；合入后 CI 自动打包发布。
- 不复用已经发布或被安装标签占用的版本，不覆盖正式标签、不可变 Release 或历史安装包。
- 每次正式更新同时产出并发布 `@advance-lion/dsh-industry-research` npm 包。Git 包继续使用旧名称，两者共用源码提交和版本；不得直接改名破坏旧 Git 安装用户。npm 只发布通过 Windows/macOS 安装验收的预构建 TGZ，使用 GitHub Actions OIDC Trusted Publisher，不保存长期 npm 发布密钥。重跑发布须核对已发布包的 integrity，相同则跳过，不同则失败。
- 保留 Windows/macOS 构建、测试、安装包及宿主更新验收。校验失败时停止发布，修复后重跑；不得跳过检查以制造发布成功。
- 发布必须绑定通过验证的同一个源码提交，并包含 ZIP、TGZ、SHA256、发布清单和更新清单；完成后同步 DSH 官方插件索引。若索引写入被 main 分支保护拦截，生成已验证索引并通过单独 PR 合入，再重试失败的发布作业；不得取消分支保护。
- 涉及更新的任务收尾时，核对云端工作流、Release 资产及索引的实际结果，并提供发布链接；失败或尚在运行时如实说明状态。

具体流程和失败重试方式见 [安装及发布说明](docs/plugin-install.md#维护者发布)。
