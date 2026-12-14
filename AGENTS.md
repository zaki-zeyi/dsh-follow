# 仓库协作规则

## 安装和更新渠道

- `main` 保留 GitHub Release 安装包发布。每次正式 GitHub Release 成功后，由 `main` 触发 `npm-release.yml` 打包、双平台验收并发布同版本 npm 包，只使用对应的不可变 GitHub Release 产物。保留从 `main` 手动验收和补发的入口。
- 新版本的原地更新仅通过 DSH「插件 → 已安装 → 插件详情」的官方 npm 更新功能提供。工作台不自行安装。
- GitHub Release 安装包和固定 Git 提交仍可用于安装及兼容性验收。DSH「发现」页的 Git 插件索引已停用，发布时无需生成或同步 `dsh-plugin-index.json`。

## 每次更新都发布 Release

- 更新合入 `main` 后，必须由 `.github/workflows/release.yml` 自动构建、验证并发布 GitHub Release；只提交或合并代码不算发布完成。
- 普通代码、界面、配置及文档更新均触发发布。
- 每次提交更新时，自动同步递增 `package.json`、`package-lock.json` 的补丁版本，并新增 `docs/release-<版本>.md`；用户明确指定更高版本时使用该版本。版本必须高于所有已发布或被安装标签占用的版本。已有人工发布说明必须保留。
- `main` 受分支保护，必须通过 PR 和 Windows/macOS 两项验收合入，不直接推送或绕过保护。必过验收中的 `check-release-version.mjs` 会拦截漏升版本、锁文件版本不一致和缺失发布说明的更新；合入后 CI 自动打包发布。
- 不复用已经发布或被安装标签占用的版本，不覆盖正式标签、不可变 Release 或历史安装包。
- 保留 Windows/macOS 构建、测试、安装包及宿主更新验收。校验失败时停止发布，修复后重跑；不得跳过检查以制造发布成功。
- 发布必须绑定通过验证的同一个源码提交，并包含 ZIP、TGZ、SHA256、发布清单和更新清单。不得取消分支保护。
- 涉及更新的任务收尾时，核对云端工作流、Release 资产及 npm 发布的实际结果，并提供发布链接；失败或尚在运行时如实说明状态。

具体流程和失败重试方式见 [安装及发布说明](docs/plugin-install.md#维护者发布) 和 [npm 发布与补发说明](docs/npm-publishing.md)。
