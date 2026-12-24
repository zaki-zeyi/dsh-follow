import { englishTitle, englishRange } from '../server/report-language.mjs';
import { displayError, feishuRootName, storagePath, isEnglish, tr, workbenchFetch } from './locale.mjs';
import { RepairButton, retryLabel } from './RepairButton.jsx';
import { ReportDelivery, ReportRetry } from './ReportDelivery.jsx';
import React, { useEffect, useRef, useState } from 'react';
import { AlertCircle, ArrowLeft, ArrowUpRight, CalendarDays, CalendarRange, LoaderCircle, RefreshCw, Trash2 } from 'lucide-react';
import { StorageLocation } from './StorageLocation.jsx';
import { StorageOverview } from './StorageOverview.jsx';
import { DocumentDeleteModal } from './DocumentDeleteModal.jsx';
import { NotificationRetry } from './NotificationRetry.jsx';
import { currentBriefingLink, nextBeijingReportDay, selectCurrentBriefing } from './current-briefing.mjs';
import { TrackingCheckbox } from './TrackingCheckbox.jsx';
import { createTabStore } from './tab-store.mjs';
import { useTabEntry, useTabPolling } from './use-tab-store.js';
import './briefings.css';

const reportInfo = () => ({
  daily: { name: tr('日报'), current: tr('当日日报'), schedule: tr('设置每日追踪'), icon: CalendarDays },
  weekly: { name: tr('周报'), current: tr('当周周报'), schedule: tr('设置每周追踪'), icon: CalendarRange },
});
export function briefingActionLabel(kind) { return reportInfo()[kind].schedule; }

async function api(path, options) {
  const response = await workbenchFetch('/api/briefings' + path, { cache: 'no-store', ...options });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error ?? tr('无法读取报告记录'));
  return value;
}
const statusLabel = task => task.dailySave ? (task.dailySave.saved ? tr('日报已保存') : task.dailySave.detail) :
  task.status === 'running' && task.stage === 'dispatch' ? tr('等待发送重试 Prompt') :
  task.status === 'running' && task.stage === 'waiting_save' ? tr('等待保存') :
  task.status === 'running' && task.stage === 'saving' ? tr('正在保存') :
  ({ ready: tr('已完成'), failed: tr('失败'), interrupted: tr('已中断'), queued: tr('排队中'), running: tr('调研中') })[task.status] ?? task.status;
const isActive = task => task.status === 'running' || task.status === 'queued';
const isRetryable = task => task?.status === 'failed' || task?.status === 'interrupted';

// Share each scoped list with its history tab. The overview only needs local
// runtime records: opening it should not start a Feishu directory scan.
export const briefingsStore = createTabStore({ selectExtra: value => value?.scheduleEnabled });
const overviewStore = { ...briefingsStore, open: briefingsStore.reload };
const scopeKey = (kind, config) => 'briefings:' + JSON.stringify([kind, config?.cacheSession, config?.publicationScope, config?.documentScope]);
const loadersFor = Object.fromEntries(Object.keys(reportInfo()).map(kind => [kind, {
  cached: () => api('?kind=' + kind),
  sync: ({ force }) => api('?kind=' + kind + '&refresh=true' + (force ? '&force=true' : '')),
}]));

export function refreshBriefing(kind, config) {
  return briefingsStore.reload(scopeKey(kind, config), loadersFor[kind], { supersede: true });
}

function useReportClock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    let timer;
    const update = () => {
      clearTimeout(timer);
      const time = new Date();
      setNow(time);
      timer = setTimeout(update, nextBeijingReportDay(time) - time.getTime());
    };
    const onVisible = () => { if (!document.hidden) update(); };
    update();
    document.addEventListener('visibilitychange', onVisible);
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', onVisible); };
  }, []);
  return now;
}

export function BriefingReportCards({ restricted, config, onHistory, onSchedule, onRetry, onOpen }) {
  const now = useReportClock();
  return <section className="briefing-report-cards" aria-label={tr("公司日报与周报")}>
    {Object.keys(reportInfo()).map(kind => config
      ? <CurrentBriefing key={scopeKey(kind, config)} {...{ kind, config, now, onHistory, onSchedule, onRetry, onOpen }}/>
      : <CurrentBriefingCard key={kind} {...{ kind, onHistory }} onSchedule={restricted ? onSchedule : null} loading={!restricted} restricted={restricted}/>)}
  </section>;
}

function CurrentBriefing({ kind, config, now, ...actions }) {
  const key = scopeKey(kind, config), loaders = loadersFor[kind];
  const state = useTabEntry(overviewStore, key, loaders);
  const task = selectCurrentBriefing(state.items, kind, now);
  useTabPolling(overviewStore, key, loaders, task && isActive(task) ? 4000 : 30000);
  // Do not open a settings dialog or submit an old plan after leaving this scope.
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  async function toggle(enabled) {
    const path = '/schedule?kind=' + kind;
    if (enabled) {
      const plan = await api(path);
      if (!active.current) return;
      if (!plan.research?.companies?.length) return actions.onSchedule(kind);
      const { time, weekday, research } = plan;
      if (!plan.enabled) await api('/schedule', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind, time, weekday, research, enabled: true }),
      });
    } else {
      await api(path, { method: 'DELETE' });
    }
    await refreshBriefing(kind, config);
  }
  return <CurrentBriefingCard kind={kind} enabled={state.extra} onToggle={toggle} task={task} loading={state.status !== 'ready'} error={state.error} {...actions}/>;
}

function CurrentBriefingCard({ kind, enabled, onToggle, onOpen, task, loading, error, restricted, onHistory, onSchedule, onRetry }) {
  const { name, current, icon: Icon } = reportInfo()[kind];
  const url = currentBriefingLink(task);
  const label = task ? statusLabel(task) : loading ? tr('正在读取…') : error ? tr('读取失败') : restricted ? tr('未读取') : tr('暂无任务');
  return <article className="industry-company briefing-report-card" aria-labelledby={'briefing-report-' + kind}>
    <div className="company-top">
      <div className="briefing-report-title">
        <span className={'company-monogram' + (kind === 'weekly' ? ' color-1' : '')}><Icon size={18} aria-hidden="true"/></span>
        <h2 id={'briefing-report-' + kind}>{isEnglish() ? (kind === 'daily' ? 'Daily company report' : 'Weekly company report') : tr("公司追踪") + name}</h2>
      </div>
      <span className={'task-status ' + (task?.status ?? (error ? 'failed' : ''))} role="status" aria-label={tr("当前任务状态")}>{label}</span>
    </div>
    <div className="briefing-report-current">
      {url ? <a href={url} target="_blank" rel="noreferrer">{current}<ArrowUpRight size={16} aria-hidden="true"/></a>
        : <span>{loading && !task ? tr`正在读取${current}…` : error && !task ? tr`无法读取${current}` : restricted ? tr`绑定后可查看${current}` : task?.dailySave ? tr('日报已生成，待保存到飞书') : tr`${current}尚未发布`}</span>}
      {task?.dailySave?.saved && <p className="daily-save-detail">{displayError(task.dailySave.detail)}</p>}
      {task?.briefing.window.display && <p>{isEnglish() ? englishRange(task.briefing.window.display) : task.briefing.window.display}</p>}
    </div>
    {(error || isRetryable(task)) && <RepairButton area={error ? 'workbench' : 'briefing'} task={error ? null : task} hasRetry={!error} message={error || task?.error || task?.dailySave?.detail || name+tr('生成失败')}/>}
    <ReportRetry task={task}/>
    <ReportDelivery url={url} notification={task?.notification}/>
    <TrackingCheckbox weekly={kind === 'weekly'} checked={enabled === true}
      disabled={!onToggle || typeof enabled !== 'boolean'} onChange={onToggle}/>
    <div className="briefing-report-actions">
      <button className="secondary" type="button" onClick={() => onHistory(kind)}>{kind === 'daily' ? tr('历史日报') : tr('历史周报')}</button>
      <button className="primary" type="button" disabled={!onSchedule} onClick={() => onSchedule(kind)}>{briefingActionLabel(kind)}</button>
      {task && <button className="secondary" type="button" onClick={() => onOpen(task)}>{tr("AI 会话详情")}</button>}
      {isRetryable(task) && <button className="secondary" type="button" onClick={() => onRetry(task)}>{task.dailySave ? tr('仅重试保存') : retryLabel(task)}</button>}
    </div>
  </article>;
}

export function Briefings({ kind, config, onBack, restricted, onRead, ...props }) {
  const name = reportInfo()[kind].name;
  return <section className="industry-content briefing-history">
    <p className="industry-eyebrow">INDUSTRY INTELLIGENCE / 02</p>
    {onBack && <button type="button" className="secondary briefing-history-back" onClick={onBack}><ArrowLeft size={16} aria-hidden="true"/>{tr("返回公司档案")}</button>}
    <div className="industry-heading"><div><h1>{kind === 'daily' ? tr('历史日报') : tr('历史周报')}</h1><p>{tr("查看已归档的报告，随时回到对应的原生会话继续研究。")}</p></div></div>
    {config ? <BriefingHistory key={scopeKey(kind, config)} {...{ kind, config, ...props }}/>
      : restricted ? <div className="industry-empty"><p>{isEnglish() ? 'Connect Feishu to view past reports.' : '绑定飞书后可查看历史' + name + '。'}</p><button className="secondary" onClick={onRead}>{isEnglish() ? 'View history' : '查看历史' + name}</button></div> : <div className="industry-empty" role="status"><LoaderCircle className="spin" aria-hidden="true"/>{isEnglish() ? 'Loading reports…' : '正在读取' + name + '…'}</div>}
  </section>;
}

function BriefingHistory({ kind, config, onOpen, onRetry, onFixNotification, onRebind, notificationRevision, focusRequest }) {
  const [query, setQuery] = useState('');
  const [deleting, setDeleting] = useState(null);
  const key = scopeKey(kind, config), loaders = loadersFor[kind];
  const state = useTabEntry(briefingsStore, key, loaders);
  // The server scopes legacy records without a kind; reject mismatched cards.
  const items = state.items.filter(task => !task.briefing?.kind || task.briefing.kind === kind);
  const visible = items.filter(task => (isEnglish() ? englishTitle(task) : task.direction).includes(query));
  useTabPolling(briefingsStore, key, loaders, items.some(isActive) ? 4000 : 30000);
  useEffect(() => { if (notificationRevision) briefingsStore.reload(key, loaders); }, [notificationRevision, key, loaders]);
  useEffect(() => { if (focusRequest) setQuery(''); }, [focusRequest]);
  const name = reportInfo()[kind].name;
  // Do not claim the history is empty while its first sync is still in flight.
  const pending = !items.length && (state.status !== 'ready' || Boolean(state.syncing));
  const error = state.syncError || state.error;
  const refresh = () => briefingsStore.refresh(key, loaders);
  const onUpdated = value => briefingsStore.replaceItem(key, value.id, value);
  return <>
    <StorageOverview action={<StorageLocation config={config} category={kind}/>} path={config.feishuRoot?.locations?.[kind]?.url || tr('飞书云盘 / ') + feishuRootName(config.feishuRoot) + ' / ' + storagePath(config, kind, kind === 'daily' ? '日报' : '周报')}
      description={tr('沿用已有目录 · 北京时间 · ') + (kind === 'daily' ? tr('前一个完整自然日') : tr('前七个完整自然日')) + tr(' · 按披露日归档')} syncedAt={state.syncedAt}/>
    <div className="industry-toolbar">
      <label className="industry-search"><input aria-label={tr("搜索报告")} placeholder={tr("搜索报告")} value={query} onChange={e => setQuery(e.target.value)}/></label>
      <button type="button" className="secondary" onClick={refresh} disabled={Boolean(state.syncing)} aria-busy={Boolean(state.syncing)}><RefreshCw size={15} className={state.syncing ? 'spin' : ''} aria-hidden="true"/>{tr("刷新")}</button>
    </div>
    {error && <div className="industry-error" role="alert"><AlertCircle size={17} aria-hidden="true"/>{displayError(error)}<button type="button" onClick={refresh}>{tr("重试同步")}</button><RepairButton area="workbench"/></div>}
    {pending ? <div className="industry-empty" role="status"><LoaderCircle className="spin" aria-hidden="true"/>{isEnglish() ? 'Loading reports…' : '正在读取' + name + '…'}</div>
      : visible.length ? <div className="industry-cards">{visible.map(task => <HistoryCard key={task.id} {...{ task, kind, onOpen, onRetry, onFixNotification, onUpdated }} onDelete={() => setDeleting(task)}/>)}</div>
      : items.length ? <div className="industry-empty"><h2>{tr("没有匹配的报告")}</h2><p>{tr("试试其他关键词。")}</p></div>
      : <div className="industry-empty"><h2>{isEnglish() ? 'No ' + name.toLowerCase() + 's yet' : '暂无' + name + '记录'}</h2><p>{tr("追踪任务及其报告会保存在这里。")}</p></div>}
    {deleting && <DocumentDeleteModal key={kind + deleting.id} kind={kind} target={deleting.id} title={isEnglish() ? englishTitle(deleting) : deleting.direction} scope={config.documentScope}
      onClose={() => setDeleting(null)} onRebind={() => { setDeleting(null); onRebind?.(); }} onDeleted={() => { briefingsStore.removeItem(key, deleting.id); setDeleting(null); }}/>}
  </>;
}

function HistoryCard({ task, kind, onOpen, onRetry, onFixNotification, onUpdated, onDelete }) {
  const name = reportInfo()[kind].name;
  const publication = task.publication;
  return <article id={'task-card-' + task.id} tabIndex={-1} className="industry-company briefing-card">
    <div className="company-top"><span className="company-monogram"><CalendarDays size={18} aria-hidden="true"/></span><span className={'task-status ' + task.status}>{statusLabel(task)}</span></div>
    <h2 title={isEnglish() ? englishTitle(task) : task.direction}>{isEnglish() ? englishTitle(task) : task.direction}</h2>
    {task.briefing?.window?.display && <p className="card-meta">{isEnglish() ? englishRange(task.briefing.window.display) : task.briefing.window.display}</p>}
    {publication?.noUpdates && <div className="company-dimensions briefing-signals"><span>{isEnglish() ? (kind === 'daily' ? 'No updates today' : 'No updates this week') : '本' + (kind === 'daily' ? '日' : '周') + '无更新'}</span></div>}
    {task.dailySave?.saved && <p className="card-meta daily-save-detail">{displayError(task.dailySave.detail)}</p>}
    {(publication?.status === 'published' || task.dailySave?.saved) && publication?.url && <a className="briefing-action" href={publication.url} target="_blank" rel="noreferrer">{isEnglish() ? 'Open in Feishu' : '打开飞书' + name}<ArrowUpRight size={16} aria-hidden="true"/></a>}
    {isRetryable(task) && <RepairButton area="briefing" task={task} hasRetry message={task.error || task.dailySave?.detail || name+tr('生成失败')}/>}
    <ReportRetry task={task}/>
    <ReportDelivery url={task.publication?.url} notification={task.notification}/>
    {task.notification?.status === 'sent' && task.notification.notice && <p className="card-caption notification-redirect-notice" role="status">{task.notification.notice}</p>}
    {task.notification?.status === 'failed' && <div className="card-alert" role="alert"><AlertCircle size={15} aria-hidden="true"/><span>{displayError(task.notification.error)}</span><div className="card-alert-actions"><NotificationRetry task={task} base="briefings" onRepair={onFixNotification} onUpdated={onUpdated}/></div></div>}
    <footer className="document-card-footer">
      <button type="button" disabled={task.remoteOnly} title={task.remoteOnly ? tr('此报告没有本机 AI 会话记录') : undefined} onClick={() => onOpen(task)}>{tr("AI 会话详情 ↗")}</button>
      {isRetryable(task) && <button type="button" onClick={() => onRetry(task)}>{task.dailySave ? tr('仅重试保存') : retryLabel(task)}</button>}
      <button type="button" className="document-delete" aria-label={isEnglish() ? 'Delete ' + englishTitle(task) : tr('删除') + name + '：' + task.direction} title={isEnglish() ? 'Delete report' : tr('删除') + name} onClick={onDelete}><Trash2 size={15} aria-hidden="true"/></button>
    </footer>
  </article>;
}
