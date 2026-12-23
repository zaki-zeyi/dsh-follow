# 0.13.207 · 主题日报补建和交付诊断

- 新建主题时若首次总报尚未确定根目录，工作台会保留自动开启日报的选择。核验总报、目录与原账号后尝试创建计划，可在设置日报中取消。不会根据旧版本的未确认记录重新创建计划。
- 微信绑定后可跳过私聊引导。跳过后仍会尝试直接推送。微信明确要求先回复时，原账号私聊后恢复补发。发送结果不明时保留人工核对。
- 选模界面提示最近一次实际调用遇到的鉴权、额度、权限、模型缺失或限流问题。模型限流时显示延后重试提示。保存设置不额外发起模型调用。
- 改进飞书 CLI 下载超时识别和有限重试。回执中的单层 Markdown、尖括号、反引号或首尾空白可安全移除，仍需回读核验文档。
- 增加日报调度、首次调用恢复、微信确认、飞书下载和回执诊断，区分退出证据。日报按时率兼容秒或毫秒格式的到期时间。[查询方法](diagnostics.md)

## English

Daily scheduling can wait for the first topic report and verified folder. The WeChat chat prompt is optional. Model availability, download timeouts, receipt validation and report delivery now have more detailed diagnostics.
