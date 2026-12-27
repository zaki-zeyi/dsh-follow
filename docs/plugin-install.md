# 安装与发布

安装包名 `dsh-follow`，页签「资讯追踪平台」。正式版本以 [GitHub Releases](https://github.com/zaki-zeyi/dsh-follow/releases) 为准。

工作台支持该版本发布时的 DSH 及更早版本。升级到更新的 DSH 前，请查看工作台的发布说明，确认兼容情况。

## 用户安装

新包发布后，在 DSH「插件 → 添加插件」中输入 `dsh-follow` 安装，再按提示启用。以后在「插件 → 已安装 → 资讯追踪平台」详情页更新。网页端的下载、安装和执行均在 DSH 服务端发生。

如需固定 Git 版本，从对应的 [GitHub Release](https://github.com/zaki-zeyi/dsh-follow/releases) 下载 `update-manifest.json` 读取 `installCommit`，在「添加插件」填写 `https://github.com/zaki-zeyi/dsh-follow.git#<安装提交>`。

本地目录安装：从 GitHub Releases 下载所需版本的 `desktop.zip`，解压后在弹窗填写包含 `package.json` 的目录绝对路径。网页版填写服务所在机器上的路径。保留目录，按宿主提示启用或重新加载。ZIP 包含 Windows/macOS x64、arm64 的原生终端依赖。

也可使用宿主 CLI：

```sh
dsh plugin --profile <profile> add 'https://github.com/zaki-zeyi/dsh-follow.git#<安装提交>'
dsh plugin --profile <profile> add <tgz绝对路径>
```

先核对安装页面显示的版本，再启用插件。下载 ZIP/TGZ 后可使用同名 `.sha256` 校验文件。Windows 示例：`Get-FileHash <文件> -Algorithm SHA256`。

运行环境需要 Node.js ≥22.13，宿主需配置模型和检索工具。未绑定也能打开原生工作台；启动依赖飞书的功能时才弹窗绑定，成功后继续原操作。

首次使用飞书功能时，工作台按需下载并校验官方 `lark-cli` 固定版本（当前为 `1.0.100`）。专用程序保存在 `~/.local/share/dsh-follow/lark-cli/<版本>-<平台>-<架构>/`。绑定、监听、文档和 Agent 共用这一版本。原有 CLI、PATH、飞书账号和应用配置保持不变。用户更新全局 CLI 也不会切换工作台的版本。

未绑定时只打开首页或查看诊断不会下载。已有飞书应用的用户在升级后恢复监听时会自动准备专用程序。下载使用 SHA-256 校验，安装后复查版本和授权命令。若准备失败，请检查网络和用户目录权限，在飞书绑定窗口重新检查绑定。工作台不会因下载失败改用系统 CLI。

若网络按域名放行，自动安装只需能通过 HTTPS 访问 `registry.npmmirror.com` 和 `cdn.npmmirror.com`；下载失败不会改走 GitHub。完全断网时无法下载，扫码与授权仍需连接飞书服务。安装发生在运行 DSH 的机器上（桌面版在本机，网页版在服务端）。如果设置了 `LARK_CLI_COMMAND`，请确保指定的命令可用；工作台不会改用其他 CLI。原始资料在网页版使用网络链接；本地原始文件选择需要桌面路径桥接。安装包不包含凭据、数据库或真实报告。

默认数据目录 `~/.dsh/industry-research`。升级保留数据，插件本身不依赖精选第三方插件。

0.8.14 的标准产物为插件 ZIP/TGZ。历史 Windows 一体化 EXE 会安装官方 DSH 和精选插件，是独立发布产物，不代表最新插件版本；不以历史 EXE 代替当前版本验证。

## 从 DSH 插件页面安装与更新

新版本只在 DSH「插件 → 已安装 → 资讯追踪平台」的 npm 插件详情页提供原地更新。更新前请让在途调研与保存先完成。若当前使用旧 npm 包 `@zaki-zeyi/dsh-industry-research`、Git 或本地包，见[迁移指引](official-git-update.md#从旧安装迁移)。工作台设置仅显示当前运行版本。

从 0.13.25 起，同一预构建 Git 安装包和 ZIP 解压目录可在 Linux 的 DSH 网页版启用行研工作台；调研使用宿主原生会话，不需要安装或编译插件的旧版 PTY。Windows/macOS 的原生终端依赖保留。正式包仍不内置 Linux 的旧版交互终端；旧终端任务可查看已有记录，但需要原 PTY 的继续执行、重试或上传不受支持。如果仍依赖这些旧任务，请保留已可用的 Linux 自行构建版本。

工作台左栏标题下的黄色新版提示只打开 DSH 插件详情，不会安装或切换版本。旧版在工作台留下的更新记录仍可查阅。详见[更新和旧版迁移](official-git-update.md)。

## 维护者发布

每次更新合入 `main` 自动触发 **Publish verified plugin**，包括代码、界面、配置和文档。仓库长期规则见 [AGENTS.md](../AGENTS.md)。

每次发布按仓库规则递增版本，更新 `package.json` 和 `package-lock.json`，新增 `docs/release-<版本>.md`。README 首行用一级标题显示标语，随后展示项目名、简介、使用示例与关键词；下方依次保留安装和更新、功能列表、最新版本、问题反馈和交流（QQ 群二维码与扫码说明）、项目 PRD 链接、历史版本。

最新版本标题为「最新版本 · v<版本>」，用一个项目符号写一句话概括本版特性，并链接完整发布说明；更新时将上一版的一句话摘要及发布说明链接移入历史版本列表，不删除旧记录。项目简介和功能列表的每项说明各用一句话；详细内容留在[工作台功能详解](workbench-features.md)和[开发与验证](development.md)。Windows 和 macOS 的必过验收均通过 `check-release-version.mjs` 检查版本、发布说明和 README。构建、验收及 Release 都绑定合入后的同一个源码提交。

发布流程串行排队，不取消正在发布的任务；已发布源码不会重复发版。`main` 受 PR 和双平台必过检查保护，发布机器人不直接向 `main` 提交版本号。保持 Release immutability 已开启。

发布分支是源码镜像加验证产物；安装内容仍由安装清单的 `files` 决定。版本准备完成后的流程：

1. Windows 和 macOS 分别运行构建、业务测试、浏览器测试，并使用 DSH 同版本 pnpm 从本次源码提交冷安装，验证所有运行依赖可解析且工作台可启动。两平台另用隔离的 DSH 宿主和固定 Git 提交验收安装兼容性、宿主更新失败恢复及重启后数据保留。
2. 打包 ZIP/TGZ，校验独立安装、页面、生产依赖和 Windows/macOS 原生 PTY。Linux 网页端单独复验同样不含 Linux PTY 的安装包，确认 TGZ/ZIP 能启动，解压目录可由 DSH 宿主安装并在浏览器运行原生会话。
3. 从通过验证的 Windows ZIP 恢复原目录，校验版本、源码提交和 SHA256。
4. 把安装目录写成 release 分支的发布提交：父提交同时指向上一发布提交和产出该产物的源码提交，内容为源码目录叠加验证产物，使用普通 push 保留历史，不强制覆盖。
5. 冷缓存安装显式带 #release 的公开 GitHub 链接，断言安装版本等于源码版本并运行安装包验收。
6. 创建与源码提交绑定的版本标签和 GitHub Release，上传版本包、校验文件及来源清单。
7. 正式 Release 发布后，`npm` 作业启动 [npm 打包、双平台验收和发布](npm-publishing.md)，并等待对应的 npm 运行完成。npm 发布使用该次 Release 的精确版本。

GitHub Release 的验收失败时不创建 Release，可在 Actions 重跑失败作业。若安装标签已发布但后续失败，先检查能否重试失败作业完成同一验证产物的发布；如需改动源码或重新构建，则递增补丁版本，经 PR 合入后重新发布，不覆盖已占用标签。若 Release 已成功而 npm 发布失败，按 [npm 补发说明](npm-publishing.md)重试对应版本。不同源码不得复用同名正式版本。仓库默认分支为 `main`，固定提交安装入口使用发布分支的预构建提交。

`release` 与 `main` 共享历史。两种安装方式共用源码清单里的版本号和依赖列表。构建正式包时才添加 `bundledDependencies`，对应的全部生产依赖一并内置。发布校验会检查这项生成字段及其余清单内容，因此源码 Git 安装仍会解析依赖，正式安装包仍可离线安装。前端构建依赖列入 `devDependencies`，`files` 限制实际打包内容。

需要时可在 `release` 分支 `git merge main`，版本号、依赖与其他源码修改一样正常合并，无需 `git checkout --ours package.json`、自定义 merge driver 或本机 Git 配置。注意：手工合并仅同步源码和清单，不会重新生成 `dist` 和内置依赖，不能代替构建、验收和正式发布；不要把这种未发布的中间状态当成新版本安装包。反向把 `release` 合并进 `main` 只会把构建产物和生产依赖带进开发分支。

安装分支不镜像 `.github`：工作流的创建和修改需要 `workflow` 权限，发布工作流内置的 `GITHUB_TOKEN` 没有该权限（实测该凭据能推送普通提交、推送工作流文件被拒），把 `.github` 纳入安装分支会让发布推送失败。手工合并 `main` 时，`main` 改过的工作流报「deleted by us」冲突，`main` 新增的工作流会被直接带回；两种情况都在提交前执行 `git rm -r .github` 再推送，下一次发布也不会带回 `.github`。发布分支不再触发源码验收工作流（`acceptance.yml` 已忽略 `release`）。

本地复现：

```sh
npm ci --ignore-scripts
npm run acceptance
npm run plugin:pack
npm run plugin:check-pack
node scripts/release-acceptance.mjs
node scripts/publish-git-plugin.mjs --output <新的临时目录>   # 不加 --push 时只在本地生成安装提交
node scripts/git-install-acceptance.mjs --pnpm-cli <宿主pnpm入口> --expected-version <正式版本>
```

Linux 复验须使用未内置 Linux `pty.node` 的 ZIP/TGZ（例如 Windows CI 产物）；安装 Playwright Chromium 后，设 `DSH_CLI_PATH` 为 DSH 的 `lib/bin.js` 绝对路径，再运行 `node scripts/release-acceptance.mjs --without-legacy-pty --native-host`。如需冷缓存验证已发布的 Git 安装包，可为 Git 验收命令加 `--without-legacy-pty --source <固定提交安装地址>`。

macOS CI 运行包安装及浏览器验收，不等同于真实 macOS 桌面应用点击验收。真实飞书授权、模型调研、音视频转写和机器人消息需要实际环境单独验收。

## 官方定时服务前置条件

定时日报/周报借用宿主的官方 Schedule 服务。DSH 0.2.0-rc.2 默认 Web composition 未加载此服务；需由宿主安装并启用官方 `@deepseek-ai/dsh-experimental-schedule-bundle`（或等价官方Schedule配置）。例如：`dsh plugin --profile <profile> add @deepseek-ai/dsh-experimental-schedule-bundle`。行研插件不注册或占有共享schedule组件。缺少服务时明确返回503；手动调研、报告与飞书连接仍可使用。隔离真实宿主验收显式加载官方Schedule，与生产插件包所有权分离。
