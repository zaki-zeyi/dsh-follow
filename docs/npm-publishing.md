# npm 发布与验收

每次 `main` 完成正式 GitHub Release 后，**Publish verified plugin** 会为该 Release 的精确标签触发 **Publish verified npm bundle**。npm 包只从该不可变 Release 打包，Windows 和 macOS 都通过安装验收后才发布同版本到 `latest`。DSH 通过插件详情页检查 npm 新版本；GitHub Release 不因 npm 失败而撤销。

从 0.13.168 开始，修改仓库根目录的 `README.md` 即可更新 npm 和 DSH 的插件详情。构建时将该文件原样保存到安装包的 `docs/github-readme.md`。npm 打包只读取对应发行版中的这份文件，把 HTML 图片和折叠说明转换为 Markdown，并将相对链接指向同一源码提交。离线安装包仍单独提供安装说明。早期版本补发保留原有短介绍模板。

从 0.13.171 开始，npm 和 DSH 插件详情省略「历史版本」章节，保留「最新版本」及其他章节。GitHub README 和安装包中的原始快照保留完整历史。补发旧版时沿用该版本原有的 README 格式。

从 0.13.205 开始，[中文 README](../README.md) 和 [英文 README](README.en.md) 分别维护。更新功能或说明图时请同时核对两页。GitHub 页面顶部提供双向语言链接。npm 首页沿用中文版并链接到同一提交的英文版。安装包根据两页生成 DSH 的中英文详情文档，显式指定对应的 meta.detail，避免中文页面回退到英文。

产品截图使用仓库内的 PNG 原图，放在 `assets/market/` 下。README 中每张截图表格对应插件市场的一个展示位，最多 8 个。单张直接使用原图，多张按表格横排或竖排合并。联系二维码留在 `docs/` 下。更换截图后运行 `npm run market:sync`（需要 Playwright Chromium），连同新生成的图片和 `screenshots.json` 一起提交。插件市场在下次抓取仓库时更新。

首次验收或手动补发时，从 `main` 打开 **Publish verified npm bundle**。默认 **Verify only**，生成由 Windows 和 macOS 验收的 `verified-npm-candidate` 产物，不上传 npm。可以指定不可变 Release 标签，留空使用最新正式 Release。补发请指定失败版本的精确标签，关闭 **Verify only**；也可从主发布流程的 `npm` 作业摘要打开对应的 npm 运行，重跑失败作业。请先补齐失败版本再发布更高版本：流程不会把 `latest` 回退到旧版。

正式包默认使用所选 Release 的原版本并发到 `latest`。同一产物可分别用 `原版本-beta.1` 和 `原版本-beta.2` 验收 npm 更新，这些版本发到 `beta`。两个 beta 都可从 DSH「添加插件」用含精确版本的 npm 包名安装。要测试原地更新，先装 beta.1，再在详情页开启「显示预发布版本」并选 beta.2。

源码、Git 安装包和正式 npm 包统一使用 `dsh-follow`，发布工作流固定使用这个包名。它仍能校验改名前的历史 Release。旧包名的安装需要按[迁移说明](official-git-update.md#从旧安装迁移)切换到 `dsh-follow`。

旧包的发布权限不会转移给 `dsh-follow`。首次发布时，维护者应选取 **Publish verified npm bundle** 运行的 `verified-npm-candidate`：确认两平台通过、包名和版本正确后，用有权发布该名称的 npm 账号发布产物中的原始 `.tgz`（不要重新打包）。然后在新包的 [Trusted Publisher](https://docs.npmjs.com/trusted-publishers/) 设置中关联仓库 `zaki-zeyi/dsh-follow`、工作流 `npm-release.yml`，允许直接 `npm publish`。若合入时尚未配置，GitHub Release 仍可用；完成首发和绑定后，按上文补发失败版本。后续自动发布和手动补发使用 OIDC，无需长期 npm token；重试会比对 registry 摘要，拒绝覆盖同版本不同的产物。
