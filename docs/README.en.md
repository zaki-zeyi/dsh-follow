# What you follow matters most!

<p align="center"><a href="../README.md">中文</a> · <strong>English</strong></p>

# dsh-follow · AI-powered news tracking and industry research
**Describe a topic in one sentence. Your AI agent searches the web daily, saves reports in Feishu and sends updates through Feishu and WeChat. You can ask follow-up questions in either app and reuse your best research prompts.**

**Follow public companies, new AI models, job openings, game releases, emerging technologies or trending searches. You choose the sources, questions and report format.**

| <img width="1500" alt="News Tracker showing tracked topics and the daily digest" src="../assets/market/workbench-overview.png" /> |
| :---: |

**AI research · Daily news tracking · Feishu and WeChat alerts · Topic and company libraries · Recording transcription**

## Install and update
Installation
- Install and open [DeepSeek Harness](https://www.deepseek.com/harness) (DSH).
- In **Plugins → Add plugin**, enter `dsh-follow` and install the [npm package](https://www.npmjs.com/package/dsh-follow) (recommended).
- You can also download a ZIP from [GitHub Releases](https://github.com/zaki-zeyi/dsh-follow/releases). The [installation guide](plugin-install.md) and [migration guide](official-git-update.md#从旧安装迁移) explain how to install from a specific Git commit or keep your existing data.
- Open **News Tracker** in the sidebar. Choose a model with the tools you need, connect Feishu and select a root folder for your reports.

Updates
- For npm installations, open **Plugins → Installed → dsh-follow** and select **Update**.

## Feedback and support
| QQ group | WeChat support |
| --- | --- |
| <img src="qq-group.jpg" width="220" alt="QR code to join the News Tracker QQ group"> | <img src="wechat-support.jpg" width="220" alt="QR code for News Tracker support on WeChat"> |

Scan a code above or select **Contact us** at the bottom of the sidebar to report a problem, suggest an improvement or share a research workflow.

## Features
- [Set up a topic](workbench-features.md#专题追踪与日报汇总). Select **Track a topic**, enter a question, choose sources and add instructions. Review the prompt, then select **Start**. For example, “Track new open-weight speech recognition models. List each release date, supported languages, license and model card. Flag any license changes.”

| <img width="380" alt="Topic setup with a research question, sources and prompt preview" src="../assets/market/topic-settings.png" /> |
| :---: |

- [Connect Feishu and WeChat](feishu-auth-recovery.md). Receive report links in either app and message the agent privately to check progress or ask follow-up questions.

| <img width="370" alt="A report notification and a follow-up in Feishu" src="../assets/market/feishu-chat.png" /> | <img width="300" alt="A report notification and a follow-up in WeChat" src="../assets/market/wechat-chat.png" /> |
| :---: | :---: |

- [Track a topic](workbench-features.md#专题追踪与日报汇总). The first run creates an overview. Each daily report is saved separately so you can compare changes over time. New topics default to 10:00 Beijing time. You can change the schedule and research window in the topic’s daily report settings.
- [Read the daily digest](workbench-features.md#专题追踪与日报汇总). Get one summary of all your topics with links to the original reports. Select **Digest history** to revisit an earlier day.
- [Build company profiles](workbench-features.md#公司追踪飞书绑定与友商分析). Open **Company profiles → Track companies**. Choose companies, sources and areas to research, such as funding, products or team experience. The agent adds findings and sources to each Feishu profile.

| <img width="650" alt="Company profiles with research dimensions and links to saved documents" src="../assets/market/company-library.png" /> |
| :---: |

- [Schedule daily and weekly company reports](workbench-features.md#日报与周报fr-02). Use **Set up daily tracking** and **Set up weekly tracking** independently. Keep DSH running for scheduled research. All schedules use Beijing time (UTC+8).

| <img width="380" alt="Company tracking settings for selecting companies, sources and dimensions" src="../assets/market/company-briefing.png" /> |
| :---: |

- [Compare competitors](workbench-features.md#公司追踪飞书绑定与友商分析). Select company profiles and choose what to compare. The agent uses only those profiles, cites sources and flags gaps in the evidence.
- [Import other materials](workbench-features.md#其他资料fr-04). Open **Other materials** to add a recording, document or web link. The agent transcribes recordings, links meeting notes to the transcript and source, and adds relevant findings to company profiles.

| <img width="600" alt="A company document after importing research material" src="../assets/market/material-document.png" /> |
| :---: |
| <img width="620" alt="Source citations in a Feishu company profile" src="../assets/market/material-citations.png" /> |

- [Continue a research conversation](workbench-features.md#模型聊天与反馈). Open **AI chat** on a topic or the chat details on a report to return to the original DSH conversation. Ask for more evidence, request a comparison or refine a finding.

| <img width="600" alt="The original DSH conversation for a research task" src="../assets/market/research-session.png" /> |
| :---: |

- [Retry a report or get AI help](workbench-features.md#报告卡片与巡检). If a report fails, use the retry action on its card to continue in the original conversation. If DSH asks you to check the model, resolve that first. For workspace issues, open **Get AI help**.

| <img width="300" alt="Get AI help in the workbench" src="../assets/market/repair-button.png" /> |
| :---: |
| <img width="1000" alt="The DSH troubleshooting conversation" src="../assets/market/repair-session.png" /> |

<details>
<summary>Language and Feishu folders</summary>

The screenshots and linked guides use Chinese. News Tracker follows the DSH language and uses English for non-Chinese locales. Switching languages preserves open forms and drafts. New reports and schedules use the language selected at creation. Existing schedules, past reports and your own instructions stay intact.

Switching languages keeps the same Feishu account, folders and document links. You may see the default root folder **信息追踪平台**, the older **行研工作台** folder or a **主题追踪** subfolder. You can choose a name under **Set Feishu root folder**. Changing the interface language leaves your account region unchanged. International Lark authorization and delivery have not been verified.

</details>

## Latest release

- [View the latest release notes and download the installation files](https://github.com/zaki-zeyi/dsh-follow/releases/latest).

## Project requirements

[News Tracker product requirements on Feishu (Chinese)](https://zcnnosk3k1j9.feishu.cn/wiki/DClUwzIndiJ5i3kFWgmcECkQnYc)

## Release history

<details>
<summary>View past releases</summary>

[Browse all versions, release notes and installation files on GitHub](https://github.com/zaki-zeyi/dsh-follow/releases).

</details>
