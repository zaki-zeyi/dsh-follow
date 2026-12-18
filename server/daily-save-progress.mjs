// Expose only progress, never the draft URL, job payloads or internal errors.
export function dailySaveProgress(store, task) {
  if (task.briefing?.kind !== 'daily' || !task.queuedSave || task.status === 'ready') return;
  const jobs = store.saveJobs(task.id);
  const report = jobs.find(job => job.role === 'report');
  const saved = Boolean(report?.status === 'done' && report.result?.url &&
    report.result.url === task.publication?.url);
  const unfinished = jobs.filter(job => !['done', 'skipped'].includes(job.status));
  const current = unfinished.find(job => job.status === 'failed') ??
    (report && report.status !== 'done' ? report : unfinished.find(job => job.role === 'company') ?? unfinished[0]);
  const phase = current?.role === 'company' ? '公司档案同步' :
    current?.role === 'companyIndex' ? '公司索引更新' : saved ? '归档确认' : '日报保存';
  const state = task.status === 'interrupted' ? '已中断' :
    task.status === 'failed' || current?.status === 'failed' ? '失败' :
    current?.paused === 'authorization' ? '等待原账号重新授权' :
    current?.paused === 'network' ? '等待网络恢复' :
    current?.attempt ? '重试中' : current?.status === 'pending' ? '排队中' : '进行中';
  return { saved, detail: phase + state };
}
