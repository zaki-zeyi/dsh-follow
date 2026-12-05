# npm 发布与验收

每次 `main` 完成正式 GitHub Release 后，**Publish verified plugin** 会为该 Release 的精确标签触发 **Publish verified npm bundle**。npm 包只从该不可变 Release 打包，Windows 和 macOS 都通过安装验收后才发布同版本到 `latest`。DSH 通过插件详情页检查 npm 新版本，不依赖「发现」索引；GitHub Release 不因 npm 失败而撤销。

首次验收或手动补发时，从 `main` 打开 **Publish verified npm bundle**。默认 **Verify only**，生成由 Windows 和 macOS 验收的 `verified-npm-candidate` 产物，不上传 npm。可以指定不可变 Release 标签，留空使用最新正式 Release。补发请指定失败版本的精确标签，关闭 **Verify only**；也可从主发布流程的 `npm` 作业摘要打开对应的 npm 运行，重跑失败作业。请先补齐失败版本再发布更高版本：流程不会把 `latest` 回退到旧版。

正式包默认使用所选 Release 的原版本并发到 `latest`。同一产物可分别用 `原版本-beta.1` 和 `原版本-beta.2` 验收 npm 更新，这些版本发到 `beta`。两个 beta 都可从 DSH「添加插件」用含精确版本的 npm 包名安装。要测试原地更新，先装 beta.1，再在详情页开启「显示预发布版本」并选 beta.2。

默认发布名为 `@zaki-zeyi/dsh-industry-research`。可用 GitHub Actions 仓库变量 `DSH_NPM_PACKAGE_NAME` 指定另一个受控的 scoped 包名。包名仅用于 npm 产物与其中的模块引用，Git 安装继续使用原仓库的安装包。

首次发布需由有 scope 发布权限的 npm 账户发布 **Verify only** 产出的已验收 tarball，再为该包配置 [npm Trusted Publisher](https://docs.npmjs.com/trusted-publishers/)，关联 `zaki-zeyi/dsh-industry-research` 的 `npm-release.yml`，允许直接 `npm publish`。应在合入自动发布配置之前完成首发和绑定。后续自动发布和手动补发均使用 OIDC，无需长期 npm token；重试会比对 registry 摘要，拒绝覆盖同版本不同的产物。
