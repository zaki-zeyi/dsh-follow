export const beijingDate = date => new Date(date.getTime() + 8 * 3600000).toISOString().slice(0, 10);

// A daily belongs to its delivery day. Legacy full-day windows end at
// midnight on that day, even when the research covers several earlier days.
export function isDailyForDate(task, date) {
  if (!date) return false;
  const window = task.topic?.window ?? task.briefing?.window;
  if (!task.scheduled?.scheduledFor && window?.reportDate) return window.reportDate === date;
  const time = Date.parse(task.scheduled?.scheduledFor ?? window?.end ?? task.createdAt);
  return Number.isFinite(time) && beijingDate(new Date(time)) === date;
}
