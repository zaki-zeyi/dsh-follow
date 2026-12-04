# npm 发布与验收

打开 GitHub Actions 的 **Publish verified npm bundle**。默认先运行 **Verify only**，生成由 Windows 和 macOS 验收的 `verified-npm-candidate` 产物。可指明不可变 GitHub Release 标签，留空使用最新正式 Release。

正式包默认使用所选 Release 的原版本并发到 `latest`。同一产物可分别用 `原版本-beta.1` 和 `原版本-beta.2` 验收 npm 更新，这些版本发到 `beta`。两个 beta 都可从 DSH「添加插件」用含精确版本的 npm 包名安装。要测试原地更新，先装 beta.1，再在详情页开启「显示预发布版本」并选 beta.2。

默认发布名为 `@zaki-zeyi/dsh-industry-research`。可用 GitHub Actions 仓库变量 `DSH_NPM_PACKAGE_NAME` 指定另一个受控的 scoped 包名。包名仅用于 npm 产物与其中的模块引用，Git 安装继续使用原仓库的安装包。

首次发布前，用有 scope 发布权限的 npm 账户对验收过的 tarball 完成首发，并为该包配置 [npm Trusted Publisher](https://docs.npmjs.com/trusted-publishers/)，关联 `zaki-zeyi/dsh-industry-research` 的 `npm-release.yml`，允许直接 `npm publish`。后续可从 `main` 手动运行工作流，关闭 **Verify only** 后使用 OIDC 发布；它会比对 registry 中的摘要，拒绝覆盖同版本不同的产物。
