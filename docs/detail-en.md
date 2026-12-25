# What you follow matters most!

[中文](https://github.com/zaki-zeyi/dsh-follow/blob/20314e20b7cf193dbcfcdf71ec5b2fc19709dc14/README.md) · **English**

# dsh-follow · AI-powered news tracking and industry research
**Describe a topic in one sentence. Your AI agent searches the web daily, saves reports in Feishu and sends updates through Feishu and WeChat. You can ask follow-up questions in either app and reuse your best research prompts.**

**Follow public companies, new AI models, job openings, game releases, emerging technologies or trending searches. You choose the sources, questions and report format.**

| ![News Tracker showing tracked topics and the daily digest](https://raw.githubusercontent.com/zaki-zeyi/dsh-follow/20314e20b7cf193dbcfcdf71ec5b2fc19709dc14/assets/market/workbench-overview.png) |
| :---: |

**AI research · Daily news tracking · Feishu and WeChat alerts · Topic and company libraries · Recording transcription**

## Install and update
Installation
- Install and open [DeepSeek Harness](https://www.deepseek.com/harness) (DSH).
- In **Plugins → Add plugin**, enter `dsh-follow` and install the [npm package](https://www.npmjs.com/package/dsh-follow) (recommended).
- You can also download a ZIP from [GitHub Releases](https://github.com/zaki-zeyi/dsh-follow/releases). The [installation guide](https://github.com/zaki-zeyi/dsh-follow/blob/20314e20b7cf193dbcfcdf71ec5b2fc19709dc14/docs/plugin-install.md) and [migration guide](https://github.com/zaki-zeyi/dsh-follow/blob/20314e20b7cf193dbcfcdf71ec5b2fc19709dc14/docs/official-git-update.md#从旧安装迁移) explain how to install from a specific Git commit or keep your existing data.
- Open **News Tracker** in the sidebar. Choose a model with the tools you need, connect Feishu and select a root folder for your reports.

Updates
- For npm installations, open **Plugins → Installed → dsh-follow** and select **Update**.

## Feedback and support
| QQ group | WeChat support |
| --- | --- |
| ![QR code to join the News Tracker QQ group](https://raw.githubusercontent.com/zaki-zeyi/dsh-follow/20314e20b7cf193dbcfcdf71ec5b2fc19709dc14/docs/qq-group.jpg) | ![QR code for News Tracker support on WeChat](https://raw.githubusercontent.com/zaki-zeyi/dsh-follow/20314e20b7cf193dbcfcdf71ec5b2fc19709dc14/docs/wechat-support.jpg) |

Scan a code above or select **Contact us** at the bottom of the sidebar to report a problem, suggest an improvement or share a research workflow.

## Features
- [Set up a topic](https://github.com/zaki-zeyi/dsh-follow/blob/20314e20b7cf193dbcfcdf71ec5b2fc19709dc14/docs/workbench-features.md#专题追踪与日报汇总). Select **Track a topic**, enter a question, choose sources and add instructions. Review the prompt, then select **Start**. For example, “Track new open-weight speech recognition models. List each release date, supported languages, license and model card. Flag any license changes.”

| ![Topic setup with a research question, sources and prompt preview](https://raw.githubusercontent.com/zaki-zeyi/dsh-follow/20314e20b7cf193dbcfcdf71ec5b2fc19709dc14/assets/market/topic-settings.png) |
| :---: |

- [Connect Feishu and WeChat](https://github.com/zaki-zeyi/dsh-follow/blob/20314e20b7cf193dbcfcdf71ec5b2fc19709dc14/docs/feishu-auth-recovery.md). Receive report links in either app and message the agent privately to check progress or ask follow-up questions.

| ![A report notification and a follow-up in Feishu](https://raw.githubusercontent.com/zaki-zeyi/dsh-follow/20314e20b7cf193dbcfcdf71ec5b2fc19709dc14/assets/market/feishu-chat.png) | ![A report notification and a follow-up in WeChat](https://raw.githubusercontent.com/zaki-zeyi/dsh-follow/20314e20b7cf193dbcfcdf71ec5b2fc19709dc14/assets/market/wechat-chat.png) |
| :---: | :---: |

- [Track a topic](https://github.com/zaki-zeyi/dsh-follow/blob/20314e20b7cf193dbcfcdf71ec5b2fc19709dc14/docs/workbench-features.md#专题追踪与日报汇总). The first run creates an overview. Each daily report is saved separately so you can compare changes over time. New topics default to 10:00 Beijing time. You can change the schedule and research window in the topic’s daily report settings.
- [Read the daily digest](https://github.com/zaki-zeyi/dsh-follow/blob/20314e20b7cf193dbcfcdf71ec5b2fc19709dc14/docs/workbench-features.md#专题追踪与日报汇总). Get one summary of all your topics with links to the original reports. Select **Digest history** to revisit an earlier day.
- [Build company profiles](https://github.com/zaki-zeyi/dsh-follow/blob/20314e20b7cf193dbcfcdf71ec5b2fc19709dc14/docs/workbench-features.md#公司追踪飞书绑定与友商分析). Open **Company profiles → Track companies**. Choose companies, sources and areas to research, such as funding, products or team experience. The agent adds findings and sources to each Feishu profile.

| ![Company profiles with research dimensions and links to saved documents](https://raw.githubusercontent.com/zaki-zeyi/dsh-follow/20314e20b7cf193dbcfcdf71ec5b2fc19709dc14/assets/market/company-library.png) |
| :---: |

- [Schedule daily and weekly company reports](https://github.com/zaki-zeyi/dsh-follow/blob/20314e20b7cf193dbcfcdf71ec5b2fc19709dc14/docs/workbench-features.md#日报与周报fr-02). Use **Set up daily tracking** and **Set up weekly tracking** independently. Keep DSH running for scheduled research. All schedules use Beijing time (UTC+8).

| ![Company tracking settings for selecting companies, sources and dimensions](https://raw.githubusercontent.com/zaki-zeyi/dsh-follow/20314e20b7cf193dbcfcdf71ec5b2fc19709dc14/assets/market/company-briefing.png) |
| :---: |

- [Compare competitors](https://github.com/zaki-zeyi/dsh-follow/blob/20314e20b7cf193dbcfcdf71ec5b2fc19709dc14/docs/workbench-features.md#公司追踪飞书绑定与友商分析). Select company profiles and choose what to compare. The agent uses only those profiles, cites sources and flags gaps in the evidence.
- [Import other materials](https://github.com/zaki-zeyi/dsh-follow/blob/20314e20b7cf193dbcfcdf71ec5b2fc19709dc14/docs/workbench-features.md#其他资料fr-04). Open **Other materials** to add a recording, document or web link. The agent transcribes recordings, links meeting notes to the transcript and source, and adds relevant findings to company profiles.

| ![A company document after importing research material](https://raw.githubusercontent.com/zaki-zeyi/dsh-follow/20314e20b7cf193dbcfcdf71ec5b2fc19709dc14/assets/market/material-document.png) |
| :---: |
| ![Source citations in a Feishu company profile](https://raw.githubusercontent.com/zaki-zeyi/dsh-follow/20314e20b7cf193dbcfcdf71ec5b2fc19709dc14/assets/market/material-citations.png) |

- [Continue a research conversation](https://github.com/zaki-zeyi/dsh-follow/blob/20314e20b7cf193dbcfcdf71ec5b2fc19709dc14/docs/workbench-features.md#模型聊天与反馈). Open **AI chat** on a topic or the chat details on a report to return to the original DSH conversation. Ask for more evidence, request a comparison or refine a finding.

| ![The original DSH conversation for a research task](https://raw.githubusercontent.com/zaki-zeyi/dsh-follow/20314e20b7cf193dbcfcdf71ec5b2fc19709dc14/assets/market/research-session.png) |
| :---: |

- [Retry a report or get AI help](https://github.com/zaki-zeyi/dsh-follow/blob/20314e20b7cf193dbcfcdf71ec5b2fc19709dc14/docs/workbench-features.md#报告卡片与巡检). If a report fails, use the retry action on its card to continue in the original conversation. If DSH asks you to check the model, resolve that first. For workspace issues, open **Get AI help**.

| ![Get AI help in the workbench](https://raw.githubusercontent.com/zaki-zeyi/dsh-follow/20314e20b7cf193dbcfcdf71ec5b2fc19709dc14/assets/market/repair-button.png) |
| :---: |
| ![The DSH troubleshooting conversation](https://raw.githubusercontent.com/zaki-zeyi/dsh-follow/20314e20b7cf193dbcfcdf71ec5b2fc19709dc14/assets/market/repair-session.png) |

## Latest release

- On first open after a fresh install, a preselected option lets you share future research requests via PostHog (US) for product improvement. Sharing requires confirmation and can be turned off in Settings. Common sensitive details are filtered automatically. Updates do not prompt.

- [View the latest release notes and download the installation files](https://github.com/zaki-zeyi/dsh-follow/releases/latest).

## Project requirements

[News Tracker product requirements on Feishu (Chinese)](https://zcnnosk3k1j9.feishu.cn/wiki/DClUwzIndiJ5i3kFWgmcECkQnYc)
