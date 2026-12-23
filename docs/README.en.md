# News Tracker for DeepSeek Harness

Follow a research topic, compare companies or turn a recording into meeting notes. News Tracker runs research in DSH conversations, saves reports to Feishu and sends links through Feishu and WeChat.

## Get started

1. Install [DeepSeek Harness](https://www.deepseek.com/harness). Open **Plugins → Add plugin**, enter `dsh-follow` and install it.
2. Open **News Tracker** in the sidebar. Connect Feishu and choose the root folder where you want to keep your research. Select a DSH model with access to the tools you need.
3. Click **Track a topic**. Describe a question, choose sources and add any requirements. Review the prompt, then click **Start**.
4. Open the report in Feishu or return to the same AI chat to ask a follow-up. Connect WeChat if you want a second delivery channel.

For example, track public releases of open-weight speech models. Ask for the release date, language coverage, license and a link to the model card for each release.

## Reports and schedules

- **Topic tracking** creates an initial report and separate daily updates. New topics default to 10:00 Beijing time. Change the delivery time and research window in the topic settings. The daily digest collects the topic summaries and links to the original reports.
- **Company profiles** merge sourced findings into existing profiles. Daily and weekly reports have independent schedules.
- **Competitor analysis** compares the companies you select using only saved profiles. Missing evidence is identified in the report.
- **Other materials** accepts local files and links. For recordings, the transcript preserves the original speech. Meeting notes and relevant company findings are saved separately.

Keep DSH running for scheduled work. Times use Beijing time (UTC+8) regardless of display language. Open a failed task to retry it in its original AI chat.

## Language and Feishu

The interface follows the DSH language. Chinese locales use Chinese. English and other locales use English. Changing languages keeps your open form and draft. New research and schedules use the language selected at creation. Existing schedules, past reports and your own instructions are preserved.

The English interface uses the same Feishu account and storage as the Chinese interface. Existing document links, folder names and identifiers stay intact. Some folder names, original material, provider messages and commands may appear in Chinese. Changing the language does not change your account region. International Lark authorization and delivery have not been verified.

## Updates and help

For npm installations, open **Plugins → Installed**, select the plugin and use the DSH update action. ZIP installers are available from [GitHub Releases](https://github.com/zaki-zeyi/dsh-follow/releases). Use **Contact us** at the bottom of the sidebar for support.
