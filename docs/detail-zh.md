# dsh-follow · 资讯追踪平台

**中文** · [English](https://github.com/zaki-zeyi/dsh-follow/blob/54ff07796d1255362df75135d0b9bf5e91234017/docs/README.en.md)

**你关注的，才是重要的！**

**基于AI Agent的全网资讯追踪平台/调研行研工作台（目前资讯调研行研类下载量第一）**

**一句话设定主题，每日追踪全网动态。微信飞书操控Agent和自动推送，结构化聚合情报库（主题库、公司库）。长期沉淀调研产物，长期沉淀标准好prompt！！**

**【如：追踪股票公司信息，最新AI模型发布、找工作岗位发布、行业资讯、热门游戏短剧动漫发布、最新AI技术、热词搜索趋势等。一切皆可自定义】**

| ![主题追踪工作台](https://raw.githubusercontent.com/zaki-zeyi/dsh-follow/54ff07796d1255362df75135d0b9bf5e91234017/assets/market/workbench-overview.png) |
| :---: |

**【关键词：AI调研行研｜每日全网关注追踪｜最新资讯｜新闻动态｜飞书微信推送｜沉淀聚合总库｜录音转录聚合总库】**

## 安装和更新
安装：
- 先下载安装打开 DeepSeek harness： https://www.deepseek.com/harness
- npm安装（推荐）：在 DSH（DeepSeek harness）「插件 → 添加插件」输入 `dsh-follow` 安装。
- 安装包安装：也可从 [GitHub Releases](https://github.com/zaki-zeyi/dsh-follow/releases) 下载 ZIP，或按[安装与发布说明](https://github.com/zaki-zeyi/dsh-follow/blob/54ff07796d1255362df75135d0b9bf5e91234017/docs/plugin-install.md)使用固定 Git 提交。旧安装可按[迁移指引](https://github.com/zaki-zeyi/dsh-follow/blob/54ff07796d1255362df75135d0b9bf5e91234017/docs/official-git-update.md#从旧安装迁移)保留数据。

更新：
- 安装npm 安装的版本可在「插件 → 已安装 → 资讯追踪平台」详情页更新。


## 问题反馈和交流
| QQ 群 | 客服微信 |
| --- | --- |
| ![资讯追踪平台交流 QQ 群二维码](https://raw.githubusercontent.com/zaki-zeyi/dsh-follow/54ff07796d1255362df75135d0b9bf5e91234017/docs/qq-group.jpg) | ![资讯追踪平台客服微信 DSH buddy 二维码](https://raw.githubusercontent.com/zaki-zeyi/dsh-follow/54ff07796d1255362df75135d0b9bf5e91234017/docs/wechat-support.jpg) |

加入 QQ 群聊或客服微信，反馈问题，交流建议和使用心得。

## 功能列表
- [设定主题](#)：配置调研方向、数据源、调研维度、自定义要求（如信息整理格式），配置即 Prompt，沉淀好prompt！！。

| ![启动主题追踪设置](https://raw.githubusercontent.com/zaki-zeyi/dsh-follow/54ff07796d1255362df75135d0b9bf5e91234017/assets/market/topic-settings.png) |
| :---: |

- [飞书微信连接、资讯推送、飞书微信操控平台](https://github.com/zaki-zeyi/dsh-follow/blob/54ff07796d1255362df75135d0b9bf5e91234017/docs/feishu-auth-recovery.md)：绑定飞书微信，机器人日报推送，飞书微信操控工作台。

| ![飞书推送和会话](https://raw.githubusercontent.com/zaki-zeyi/dsh-follow/54ff07796d1255362df75135d0b9bf5e91234017/assets/market/feishu-chat.png) | ![微信推送和会话](https://raw.githubusercontent.com/zaki-zeyi/dsh-follow/54ff07796d1255362df75135d0b9bf5e91234017/assets/market/wechat-chat.png) |
| :---: | :---: |

- [主题追踪](https://github.com/zaki-zeyi/dsh-follow/blob/54ff07796d1255362df75135d0b9bf5e91234017/docs/workbench-features.md#专题追踪与日报汇总)：首次调研生成【初始总报】，后续【主题日报】独立保存，推送飞书和微信。
- [主题日报汇总](https://github.com/zaki-zeyi/dsh-follow/blob/54ff07796d1255362df75135d0b9bf5e91234017/docs/workbench-features.md#专题追踪与日报汇总)：汇总所有关注的主题日报形成【日报汇总】，推送飞书微信。
- [公司追踪与公司档案](https://github.com/zaki-zeyi/dsh-follow/blob/54ff07796d1255362df75135d0b9bf5e91234017/docs/workbench-features.md#公司追踪飞书绑定与友商分析)：指定公司开启【指定维度、信源】的调研，形成【公司档案】。

| ![公司档案列表](https://raw.githubusercontent.com/zaki-zeyi/dsh-follow/54ff07796d1255362df75135d0b9bf5e91234017/assets/market/company-library.png) |
| :---: |

- [公司追踪日报和周报](https://github.com/zaki-zeyi/dsh-follow/blob/54ff07796d1255362df75135d0b9bf5e91234017/docs/workbench-features.md#日报与周报fr-02)：每日追踪【指定公司】信息，增量聚合到【全量公司信息库】，推送飞书微信。

| ![启动公司追踪设置](https://raw.githubusercontent.com/zaki-zeyi/dsh-follow/54ff07796d1255362df75135d0b9bf5e91234017/assets/market/company-briefing.png) |
| :---: |

- [友商分析](https://github.com/zaki-zeyi/dsh-follow/blob/54ff07796d1255362df75135d0b9bf5e91234017/docs/workbench-features.md#公司追踪飞书绑定与友商分析)：【指定维度】比较【公司档案】多家公司，形成【分析报告】。
- [其他资料导入](https://github.com/zaki-zeyi/dsh-follow/blob/54ff07796d1255362df75135d0b9bf5e91234017/docs/workbench-features.md#其他资料fr-04)：解析【本地录音、文本、等文件或网络资料、内部资料】，形成逐字稿、会议纪要，并精准智能聚合到【公司信息总库】的对应区域。

| ![导入资料后的公司文档](https://raw.githubusercontent.com/zaki-zeyi/dsh-follow/54ff07796d1255362df75135d0b9bf5e91234017/assets/market/material-document.png) |
| :---: |
| ![公司档案中的资料引用](https://raw.githubusercontent.com/zaki-zeyi/dsh-follow/54ff07796d1255362df75135d0b9bf5e91234017/assets/market/material-citations.png) |

- [调研过程使用dsh会话，有补充要求可以续聊](#)

| ![调研任务的 DSH 会话](https://raw.githubusercontent.com/zaki-zeyi/dsh-follow/54ff07796d1255362df75135d0b9bf5e91234017/assets/market/research-session.png) |
| :---: |

- [插件问题一键AI修复](#)

| ![让 AI 修复入口](https://raw.githubusercontent.com/zaki-zeyi/dsh-follow/54ff07796d1255362df75135d0b9bf5e91234017/assets/market/repair-button.png) |
| :---: |
| ![工作台 AI 修复会话](https://raw.githubusercontent.com/zaki-zeyi/dsh-follow/54ff07796d1255362df75135d0b9bf5e91234017/assets/market/repair-session.png) |

## 最新版本 · v0.13.205

- README 新增居中的「中文 · English」语言切换入口，英文版补齐图文教程、使用示例和反馈渠道。
- DSH 插件详情按语言展示对应的使用说明。[完整发布说明](https://github.com/zaki-zeyi/dsh-follow/blob/54ff07796d1255362df75135d0b9bf5e91234017/docs/release-0.13.205.md)

## 项目 PRD 链接

[《全网资讯追踪平台 PRD》（飞书）](https://zcnnosk3k1j9.feishu.cn/wiki/DClUwzIndiJ5i3kFWgmcECkQnYc)
