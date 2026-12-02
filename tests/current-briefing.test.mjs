import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reportWindow } from '../src/briefing-prompt.mjs';
import { currentBriefingLink, nextBeijingReportDay, selectCurrentBriefing } from '../src/current-briefing.mjs';

const record = (id, kind, runAt, overrides = {}) => ({
  id,
  briefing: { kind, window: reportWindow(kind, new Date(runAt)) },
  createdAt: runAt,
  status: 'ready',
  publication: { status: 'published', url: `https://example.feishu.cn/docx/${id}` },
  ...overrides,
});

test('daily overview rolls over at Beijing midnight and does not use catch-up creation dates', () => {
  const old = record('old', 'daily', '2026-12-01T01:00:00Z', { createdAt: '2026-12-01T16:01:00Z' });
  const today = record('today', 'daily', '2026-12-02T01:00:00Z');
  const before = new Date('2026-12-01T15:59:59Z');
  const after = new Date('2026-12-01T16:00:00Z');
  assert.equal(nextBeijingReportDay(before), after.getTime());
  assert.equal(selectCurrentBriefing([today, old], 'daily', before), old);
  assert.equal(selectCurrentBriefing([old], 'daily', after), null);
  assert.equal(selectCurrentBriefing([old, today], 'daily', after), today);
  assert.equal(currentBriefingLink(today), today.publication.url);
});

test('weekly overview keeps this week’s report through Sunday, then clears at Beijing Monday', () => {
  const friday = record('friday', 'weekly', '2026-12-04T01:00:00Z', { createdAt: '2026-12-06T16:10:00Z' });
  assert.equal(selectCurrentBriefing([friday], 'weekly', new Date('2026-12-06T15:59:59Z')), friday);
  assert.equal(selectCurrentBriefing([friday], 'weekly', new Date('2026-12-06T16:00:00Z')), null);
  assert.equal(selectCurrentBriefing([friday], 'weekly', new Date('2026-12-07T02:00:00Z')), null);
});

test('latest current task wins regardless of status and does not inherit a published link', () => {
  const monday = record('monday', 'weekly', '2026-11-30T01:00:00Z', { createdAt: '2026-12-05T02:00:00Z' });
  const friday = record('friday', 'weekly', '2026-12-04T01:00:00Z');
  const fridayFailed = record('friday-failed', 'weekly', '2026-12-04T03:00:00Z', { status: 'failed' });
  const nextDay = record('saturday', 'weekly', '2026-12-05T01:00:00Z');
  const task = selectCurrentBriefing([monday, nextDay, fridayFailed, friday], 'weekly', new Date('2026-12-04T04:00:00Z'));
  assert.equal(task, fridayFailed);
  assert.equal(currentBriefingLink(task), null);
  assert.equal(currentBriefingLink({ ...friday, status: 'interrupted' }), null);
  assert.equal(currentBriefingLink({ ...friday, publication: { status: 'published' } }), null);
});

test('history-only remote records, unknown windows and other kinds cannot fill overview cards', () => {
  const now = new Date('2026-12-02T01:00:00Z');
  const remote = record('remote', 'daily', now, { remoteOnly: true });
  const unknown = record('unknown', 'daily', now, { briefing: { kind: 'daily', window: { display: '统计区间见文档' } } });
  const weekly = record('weekly', 'weekly', now);
  const wrongWindow = { ...weekly, briefing: { ...weekly.briefing, kind: 'daily' } };
  assert.equal(selectCurrentBriefing([remote, unknown, weekly, wrongWindow], 'daily', now), null);
});
