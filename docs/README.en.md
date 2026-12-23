<h1 align="center">dsh-follow · News Tracker</h1>

<p align="center"><a href="../README.md">中文</a> · <strong>English</strong></p>

<p align="center"><strong>Track the topics that matter to you in DeepSeek Harness.</strong></p>

Describe a topic in one sentence. News Tracker uses a DeepSeek Harness (DSH) agent to research it, save a report in Feishu and send you daily updates through Feishu and WeChat. You can ask follow-up questions in the original DSH conversation.

Try following a company, a field of research, new AI models, job openings or upcoming game releases. You choose the sources, the questions to answer and the format of the report.

| <img width="1500" alt="News Tracker showing tracked topics and the daily digest" src="../assets/market/workbench-overview.png" /> |
| :---: |

*The screenshots show the Chinese interface. The instructions below use the English controls.*

## Install and update

1. Install and open [DeepSeek Harness](https://www.deepseek.com/harness).
2. In **Plugins → Add plugin**, enter `dsh-follow` and install the [npm package](https://www.npmjs.com/package/dsh-follow).
3. Open **News Tracker** in the sidebar. Choose a model with the tools your research needs, connect Feishu and select a root folder for your reports.
4. Connect WeChat if you also want to receive reports there.

To update an npm installation, open **Plugins → Installed**, select the plugin and choose **Update**. You can also download a ZIP from [GitHub Releases](https://github.com/zaki-zeyi/dsh-follow/releases). See the [installation guide](plugin-install.md) and [migration guide](official-git-update.md#从旧安装迁移) in Chinese for other installation methods and instructions on keeping your data.

## Track your first topic

Select **Track a topic**. Enter a question, choose sources and add any instructions. Review the generated prompt, then click **Start**. Here is an example you can adapt.

> Track new open-weight speech recognition models. For each release, list the date, supported languages, license and a link to the original model card. Flag any license changes since the previous release.

| <img width="380" alt="Topic setup with a research question, sources and prompt preview" src="../assets/market/topic-settings.png" /> |
| :---: |

**Topic reports.** The first run creates an overview. Each later daily report is saved separately, so you can compare changes over time. New topics default to 10:00 Beijing time. Use the topic's daily report settings to change the schedule or the research window.

**Daily digest.** Once the daily reports are ready, the digest brings their key findings together and links back to the originals. Open **Digest history** to revisit an earlier day.

**Feishu and WeChat.** Feishu sends report links to your connected account. Connect WeChat to receive the same links there. You can also message the agent privately to check on your research or ask a follow-up question.

| <img width="370" alt="A report notification and a follow-up in Feishu" src="../assets/market/feishu-chat.png" /> | <img width="300" alt="A report notification and a follow-up in WeChat" src="../assets/market/wechat-chat.png" /> |
| :---: | :---: |

## Research companies

**Company profiles.** Open **Company profiles → Track companies**. Choose companies, sources and the dimensions you want to research, such as funding, products or team experience. New findings are merged into the relevant sections of each Feishu profile, with links to the evidence.

| <img width="650" alt="Company profiles with research dimensions and links to saved documents" src="../assets/market/company-library.png" /> |
| :---: |

**Daily and weekly reports.** Use **Set up daily tracking** and **Set up weekly tracking** to schedule each report independently. Keep DSH running for scheduled research. All schedules and reporting windows use Beijing time (UTC+8).

| <img width="380" alt="Company tracking settings for selecting companies, sources and dimensions" src="../assets/market/company-briefing.png" /> |
| :---: |

**Competitor analysis.** Select companies with saved profiles and choose what to compare. The agent uses only the selected profiles, cites its sources and flags gaps in the evidence.

## Import other materials

Open **Other materials** to add a local recording, document or web link. For recordings, the transcript preserves the original speech. Meeting notes link to the transcript and source. Relevant findings are added to the corresponding company profiles.

| <img width="600" alt="A company document after importing research material" src="../assets/market/material-document.png" /> |
| :---: |
| <img width="620" alt="Source citations in a Feishu company profile" src="../assets/market/material-citations.png" /> |

## Continue a conversation or retry a report

Open **AI chat** on a topic or the chat details on a report to return to the original DSH conversation. Ask for more evidence, request a comparison or refine a finding.

| <img width="600" alt="The original DSH conversation for a research task" src="../assets/market/research-session.png" /> |
| :---: |

If a report fails, use the retry action on its card to continue in the original conversation. If DSH asks you to check the model, resolve that first. For workspace issues, open **Get AI help**.

| <img width="300" alt="Get AI help in the workbench" src="../assets/market/repair-button.png" /> |
| :---: |
| <img width="1000" alt="The DSH troubleshooting conversation" src="../assets/market/repair-session.png" /> |

## Language and Feishu folders

The interface follows the DSH language. Chinese locales use Chinese. Other locales use English. Switching languages keeps your open form and draft. New reports and schedules use the language selected at creation. Existing schedules, past reports and your own instructions stay intact.

Switching languages keeps the same Feishu account, folders and document links. Even in English, you may see the default root folder **信息追踪平台**, the older **行研工作台** folder or a **主题追踪** subfolder. You can choose your own root folder name under **Set Feishu root folder**. Changing the interface language does not change your account region. International Lark authorization and delivery have not been verified.

## Feedback and support

Use **Contact us** at the bottom of the sidebar or scan a code below to report a problem, ask a question or share a research workflow.

| QQ group | WeChat support |
| :---: | :---: |
| <img src="qq-group.jpg" width="220" alt="QR code to join the News Tracker QQ group" /> | <img src="wechat-support.jpg" width="220" alt="QR code for News Tracker support on WeChat" /> |

## Project and releases

- [Latest release and installation files](https://github.com/zaki-zeyi/dsh-follow/releases/latest)
- [Release history](https://github.com/zaki-zeyi/dsh-follow/releases)
- [Product requirements on Feishu (Chinese)](https://zcnnosk3k1j9.feishu.cn/wiki/DClUwzIndiJ5i3kFWgmcECkQnYc)
