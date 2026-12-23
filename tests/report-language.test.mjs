import test from 'node:test';
import assert from 'node:assert/strict';
import { englishPrompt } from '../server/report-language.mjs';
import { reportNotificationText } from '../server/briefing-notifications.mjs';
import { internalNotificationText } from '../server/internal-materials.mjs';
import { documentsFor } from '../server/report-documents.mjs';
import { validateSavePayload } from '../server/queued-save-payload.mjs';
import { queuedSavePrompt } from '../server/queued-save-prompt.mjs';

const url = 'https://example.feishu.cn/docx/TestDocument123';
const publication = {target:'feishu',status:'published',url};
const topic = {question:'Flight prices', sources:['全网'], window:{display:'08:00 至 09:00（北京时间，结束时间不含）'}};
const task = {topic, publication, status:'ready', reportLanguage:'en'};

test('English daily prompts, no-update reports and delivery labels preserve source identity', () => {
  const prompt = englishPrompt(task);
  assert.match(prompt,/08:00 to 09:00 \(Beijing time, end excluded\)/);
  assert.match(queuedSavePrompt({...task,prompt},{queuedSavePath:'save.mjs',queuedSaveConfig:'save.json'}),/## Summary/);
  assert.equal(validateSavePayload(task,{noUpdates:true}).report,'No updates today.');
  assert.equal(reportNotificationText(task),'Daily topic report · Flight prices is ready\n08:00 to 09:00 (Beijing time, end excluded)\n'+url);
  assert.equal(documentsFor(task)[0].title,'Daily topic report · Flight prices');
  assert.match(reportNotificationText({...task,reportLanguage:undefined}), /专题日报/);
});

test('English materials and comparison prompts keep user content and do not re-send an existing document', () => {
  const internal = {source:'https://example.com',directoryName:'我的资料',sourceLabel:'Source ABC'};
  assert.match(englishPrompt({internal}), /我的资料/);
  assert.match(englishPrompt({analysis:{companies:['甲','Beta'],dimensions:['Custom']}}),/甲, Beta across Custom using only/);
  const minutesUrl = 'https://example.feishu.cn/docx/MeetingMinutes123';
  const text = internalNotificationText({internal,reportLanguage:'en',publication:{...publication,minutesUrl},newReportUrls:[minutesUrl]});
  assert.ok(text.includes(minutesUrl));
  assert.ok(!text.includes(url));
});
