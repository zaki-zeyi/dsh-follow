# DSH 入口：原版轮廓替换前后实拍

| 版本 | 实拍 | 宿主入口图标 |
| --- | --- | --- |
| **Before** · `7ba8d4e298b7ad5bfd11d6ebeb3f52fc28a89f38`（v0.13.82） | [截图](before.png) | 简化过的黑白放大镜鲸尾 |
| **After** · 同一基线的 v0.13.83（宿主客户端 blob `8e292bfd0b6b87057c085cda5652de773ca9edab`） | [截图](after.png) | 使用原版放大镜鲸尾的透明轮廓 |

两张图均由隔离的 DSH 0.2.1-rc.3 实际加载插件并打开「资讯追踪平台」，采用同一演示配置、浅色主题、Chromium 149.0.7827.0、1440×900、DPR 1、简体中文。显示同一左上裁切，未修改截图中的界面。右侧工作台区域逐像素相同，浏览器实际加载的蓝色 Logo 字节也一致。[Before 采集记录](before.json) · [After 采集记录](after.json)

采集采用[同一原生宿主验收方式](../../tests/fixtures/capture-dsh-entry-logo.mjs)，本次基线以 `git archive` 展开，两个宿主都配置了只指向本机的合成模型配置以避免首次登录弹窗，不调用模型或飞书。宿主 Logo 的遮罩来自仓库已有的 [蓝色 Logo 资源](../../src/assets/workbench-logo.png)：按透明通道的非空边界裁剪、以 Lanczos 重采样到 48×48，保存为无损 WebP 的透明通道；用宿主前景色显示为黑白。
