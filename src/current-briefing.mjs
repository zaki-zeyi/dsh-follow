import { reportWindow } from './briefing-prompt.mjs';

const DAY_MS = 86_400_000;
const BEIJING_OFFSET_MS = 8 * 3_600_000;

export function nextBeijingReportDay(now = new Date()) {
  return Date.parse(reportWindow('daily', now).end) + DAY_MS;
}

// The report window ends at midnight on the Beijing run date. Using this
// rather than createdAt keeps a catch-up run after midnight in its own period.
export function selectCurrentBriefing(items, kind, now = new Date()) {
  const today = reportWindow(kind, now);
  const todayEnd = Date.parse(today.end);
  const weekday = new Date(todayEnd + BEIJING_OFFSET_MS).getUTCDay();
  const periodStart = kind === 'weekly' ? todayEnd - ((weekday + 6) % 7) * DAY_MS : todayEnd;
  let current = null;
  let currentEnd = -Infinity;
  let currentCreatedAt = -Infinity;
  for (const task of items) {
    const briefing = task.briefing;
    if (task.remoteOnly || !briefing?.window || (briefing.kind && briefing.kind !== kind)) continue;
    const end = Date.parse(briefing.window.end);
    if (!(end >= periodStart && end <= todayEnd)) continue;
    const expected = end === todayEnd ? today : reportWindow(kind, new Date(end));
    if (end !== Date.parse(expected.end) || Date.parse(briefing.window.start) !== Date.parse(expected.start)) continue;
    const parsedCreatedAt = Date.parse(task.createdAt);
    const createdAt = Number.isFinite(parsedCreatedAt) ? parsedCreatedAt : -Infinity;
    if (end > currentEnd || (end === currentEnd && createdAt > currentCreatedAt)) {
      current = task;
      currentEnd = end;
      currentCreatedAt = createdAt;
    }
  }
  return current;
}

export function currentBriefingLink(task) {
  if (task?.briefing?.kind === 'daily' && task.dailySave?.saved) return task.publication?.url || null;
  return task?.status === 'ready' && task.publication?.status === 'published' ? task.publication.url || null : null;
}
