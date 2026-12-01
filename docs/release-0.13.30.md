# 0.13.30

- 新增 `@hhh!!/dsh-industry-research` npm 安装包，前端、插件和生产依赖均在发布前准备完成。
- npm 安装用户通过 DSH 官方版本列表和更新流程升级；插件详情页扩展按钮及工作台设置同步支持 npm 来源。
- 现有 Git 安装用户继续使用固定提交更新，保留原包名称、公司数据、飞书配置和任务队列。
- Windows/macOS 同时验证 Git 和 npm 安装包，GitHub Release 与 npm 使用同一源码提交和版本；发布过程核对包摘要，支持失败后重跑。
- 自动发布使用 GitHub Actions OIDC，插件索引在 npm 包实际发布并校验成功后才列出该版本。
