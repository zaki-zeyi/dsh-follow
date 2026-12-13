# 用 GitHub Release 更新 DSH 插件

## Git 安装用户

1. 从 GitHub Release 的更新清单复制固定安装提交，或下载同版本 ZIP。
2. 等正在执行的调研和保存完成，再按安装说明通过 DSH 安装该版本。

工作台的「设置 → 版本信息」显示当前运行版本。「设置 → 平台日志 → 更新日志」可查看旧版的历史更新记录。

## 从旧安装迁移

DSH 按来源和包名查找更新。已安装 npm 包或旧包名 `dsh-industry-research` 的用户可迁移到当前 Git 包 `dsh-follow`。

1. 等正在执行的调研和保存完成，记下当前数据目录（默认 `~/.dsh/industry-research`），并保留该目录。
2. 在 DSH 中卸载旧插件，再通过 GitHub Release 的固定 Git 提交或 ZIP 安装并启用。
3. 如果使用自定义数据目录，在新安装中指向同一路径并核对历史记录。

固定提交、ZIP、TGZ 和校验文件见[安装说明](plugin-install.md)。
