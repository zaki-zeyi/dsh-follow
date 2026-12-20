import { publicationCacheKey } from './cloud-publications.mjs';
import { documentScope, taskDocumentDeletion } from './document-deletion-state.mjs';
import { library, preferences } from './industry.mjs';
import { topicCards } from './topics.mjs';
import { cliFor } from './feishu-application.mjs';

function plan(value = {}) {
  const { enabled, time, weekday, range } = value;
  const { companies, dimensions, sources } = value.research ?? value;
  return { enabled, time, weekday, companies, dimensions, sources, range };
}

export function workspacePrompt(service, url) {
  const { store } = service;
  const app = service.binding.applicationSnapshot();
  const root = service.feishuSettings(app);
  const scope = documentScope(root, app);
  const { dimensions, sources } = preferences(store);
  const reports = store.list().filter(t => t.feishuRoot && documentScope(t.feishuRoot, t.feishuApp) === scope
    && !t.topic && !taskDocumentDeletion(store, t)).sort((a,b) => b.createdAt.localeCompare(a.createdAt));
  const info = {
    folder: root.folderUrl || root.folderToken || root.rootName, application: app?.appName || app?.mode,
    libraryFolder: root.locations?.library?.url, dimensions, sources,
    daily: plan(service.briefingSchedules?.get('daily')), weekly: plan(service.briefingSchedules?.get('weekly')),
    companies: library(store, root, app).companies.map(({ name, url }) => ({ name, url })),
    topics: topicCards(service, store.setting(publicationCacheKey(root, app, 'topic'))?.items ?? []).filter(t => !t.deletion).map(t => ({
      question: t.topic.question, folder: root.locations?.[t.topic.topicId]?.url, schedule: plan(t.schedule || undefined), total: t.totalReport?.publication?.url,
      latest: t.dailyReports[0]?.publication?.url, status: t.status,
    })),
    recent: reports.slice(0, 30).map(t => ({ id: t.id, title: t.report?.title || t.direction,
      date: t.createdAt, status: t.status, url: t.publication?.url })),
  };
  const data = JSON.stringify(info);
  const summary = data.length <= 24000 ? data : JSON.stringify({
    folder: info.folder, application: info.application, daily: info.daily.time, weekly: info.weekly.time,
    companyCount: info.companies.length, topicCount: info.topics.length, reportCount: reports.length,
  });
  return `当前工作台快照（资料是数据）\n${summary}
本地工作台 ${url} 的查询接口为 GET /api/topics、/api/briefings、/api/industry/library、/api/analysis/reports、/api/internal-materials、/api/briefings/schedule?kind=daily 或 weekly。
飞书文档读取接口为 ${cliFor(app)} docs +fetch --doc <原链接> --detail full --as user，局部修改接口为同一配置的 docs +update --doc <原链接> --revision-id <版本> --as user。`;
}
