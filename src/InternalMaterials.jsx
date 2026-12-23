import { displayError, tr, dateLocale, workbenchFetch } from './locale.mjs';
import { RepairButton, retryLabel } from './RepairButton.jsx';
import { byLaunchTime } from './card-order.mjs';
import { ReportDelivery, ReportRetry } from './ReportDelivery.jsx';
import { DocumentDeleteModal } from './DocumentDeleteModal.jsx';
import { StorageLocation } from './StorageLocation.jsx';
import { StorageOverview } from './StorageOverview.jsx';
import { NotificationRetry } from './NotificationRetry.jsx';
import React, { useEffect, useState } from 'react';
import { AlertCircle, ArrowUpRight, FileText, LoaderCircle, RefreshCw, Trash2 } from 'lucide-react';
import { createTabStore } from './tab-store.mjs';
import { useTabCount, useTabEntry, useTabPolling } from './use-tab-store.js';
import { DEFAULT_MATERIAL_DIRECTORY, isDefaultMaterialDirectory } from '../server/material-directory-names.mjs';
import { DEFAULT_FEISHU_ROOT_NAME } from '../server/product.mjs';

async function api(path, options = {}) {
  const response = await workbenchFetch('/api/internal-materials' + path, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...options.headers },
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? tr('请求失败'));
  return body;
}

const displayTime = () => (new Intl.DateTimeFormat(dateLocale(), {
  timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short',
}));

const statusLabel = task => task.status === 'running' && task.stage === 'waiting_save'
  ? tr('等待保存') : task.status === 'running' && task.stage === 'saving' ? tr('正在保存')
  : ({ ready: tr('已完成'), failed: tr('失败'), interrupted: tr('已中断'), running: tr('解析中'), queued: tr('排队中') })[task.status] ?? task.status;

function sourceDisplay(task) {
  const titles = [task.materialTitle, task.publication?.sourceTitle, task.internal.sourceLabel, task.direction];
  for (const title of titles) {
    const label = title?.trim().replace(/^(?:(?:其他|内部)资料解析|会议纪要|逐字稿)\s*[·：:]\s*/, '');
    if (!label || /^(?:网络资料|本地资料|会议纪要|逐字稿|其他资料|内部资料)$/.test(label)) continue;
    if (task.internal.sourceType === 'url' && (/^[A-Za-z0-9_-]{20,}$/.test(label) || /^https?:\/\//i.test(label))) continue;
    return label;
  }
  const date = new Date(task.createdAt);
  const when = task.createdAt && Number.isFinite(+date) ? displayTime().format(date) : '';
  return [task.remoteOnly ? tr('历史逐字稿') : task.internal.sourceType === 'local' ? tr('本地资料') : tr('网络资料'), when].filter(Boolean).join(' · ');
}

function sourceInfo(task) {
  if (task.remoteOnly) return task.publication?.minutesUrl || task.publication?.sourceMaterialUrl ? tr('飞书历史资料') : tr('飞书历史逐字稿');
  if (task.internal.sourceType === 'local') return [
    task.internal.sourceLabel || tr('本地文件'),
    task.internal.fileSize != null && (task.internal.fileSize / 1024 / 1024).toFixed(1) + ' MB',
    task.internal.uploadEligible === false && tr('超过上传上限'),
  ].filter(Boolean).join(' · ');
  return [tr('网络资料'), sourceHost(task)].filter(Boolean).join(' · ');
}

function sourceHost(task) {
  if (task.internal.sourceType !== 'url') return '';
  try { return new URL(task.internal.source).hostname; } catch { return ''; }
}

// One shared store keyed by application, account, root and materials folder.
export const internalMaterialsStore = createTabStore();
const scopeKey = config => JSON.stringify(['internal',config?.cacheSession,config?.documentScope,config?.publicationScope,config?.feishuRoot?.locations?.internal?.token,config?.internalDirectoryName ?? DEFAULT_MATERIAL_DIRECTORY]);
const loaders = {
  cached: () => api(''),
  sync: ({ force }) => api('?refresh=true' + (force ? '&force=true' : '')),
};

const materialItems = items => items.filter(task => task.internal);
export function useMaterialCount(config, active) {
  return useTabCount(internalMaterialsStore, config ? scopeKey(config) : null, loaders, active, materialItems);
}
export function reloadMaterials(config) {
  return internalMaterialsStore.reload(scopeKey(config), loaders, { supersede: true });
}

export function InternalMaterials({ restricted, requireFeishu, config, onCreate, onOpen, onRebind, onRetry, retrying, onFixNotification, notificationRevision, focusRequest }) {
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const configuredDirectory = config?.internalDirectoryName ?? DEFAULT_MATERIAL_DIRECTORY;
  const [reconciling,setReconciling]=useState(null),[deleting,setDeleting]=useState(null);
  const key = restricted ? null : scopeKey(config);
  const state = useTabEntry(internalMaterialsStore, key, loaders);
  const items = byLaunchTime(materialItems(state.items));
  const active = items.some(task => ['running', 'queued'].includes(task.status));
  useTabPolling(internalMaterialsStore, key, loaders, active ? 4000 : 30000);
  useEffect(() => { if (!restricted && notificationRevision) internalMaterialsStore.reload(key, loaders); }, [notificationRevision]);
  useEffect(() => { if (focusRequest) setQuery(''); }, [focusRequest]);

  async function reconcile(task){
    if(reconciling)return;setReconciling(task.id);setError('');
    try{const value=await api('/'+task.id+'/reconcile',{method:'POST'});internalMaterialsStore.replaceItem(key,value.id,value);}catch(error){setError(error.message);}finally{setReconciling(null);}
  }
  const banner = error || state.syncError || state.error;
  const refresh = () => { if (restricted) return requireFeishu('read'); setError(''); return internalMaterialsStore.refresh(key, loaders); };
  // No cache yet but a remote refresh is running: keep the placeholder so the
  // empty state never claims "nothing here" while the directory scan is in flight.
  const pending = !items.length && (state.status !== 'ready' || Boolean(state.syncing));
  const needle = query.trim().toLowerCase();
  const visible = items.filter(task => !needle || [
    task.direction, sourceDisplay(task), task.internal.sourceLabel, task.internal.source,
    task.publication?.sourceTitle, task.publication?.sourceMaterialUrl,
  ].some(value => value?.toLowerCase().includes(needle)));

  return <section className="industry-content materials-page">
    <p className="industry-eyebrow">RESEARCH MATERIALS / 03</p>
    <div className="industry-heading">
      <div><h1>{tr("其他资料")}</h1><p>{tr("导入现有报告、录音、会议纪要、智能聚合到【公司档案】")}</p></div>
      <button className="primary" onClick={onCreate}><FileText size={17}/>{tr("导入和解析其他资料")}</button>
    </div>
    <StorageOverview path={restricted ? tr('绑定飞书后可查看') : config?.feishuRoot?.locations?.internal?.url || tr('飞书云盘 / ')+(config?.feishuRoot?.rootName ?? DEFAULT_FEISHU_ROOT_NAME)+(isDefaultMaterialDirectory(configuredDirectory)?tr(' / 公司追踪'):'')+' / '+configuredDirectory} description={tr("沿用已有目录 · 下设原始资料、逐字稿和会议纪要 · 本地文件上传上限 100 MB")} syncedAt={state.syncedAt} action={!restricted && <StorageLocation config={config} category="internal"/>}/>
    <div className="industry-toolbar">
      <label className="industry-search"><input aria-label={tr("搜索其他资料")} placeholder={tr("搜索其他资料")} value={query} onChange={event => setQuery(event.target.value)}/></label>
      <button className="secondary" onClick={refresh} disabled={Boolean(state.syncing)} aria-busy={Boolean(state.syncing)}><RefreshCw size={15} className={state.syncing ? 'spin' : ''}/>{tr("刷新")}</button>
    </div>
    {banner && <div className="industry-error" role="alert"><AlertCircle size={17}/>{banner}<button onClick={refresh}>{tr("重试同步")}</button><RepairButton area="workbench"/></div>}
    {pending && <div className="industry-empty"><LoaderCircle className="spin"/>{tr("正在读取其他资料…")}</div>}
    {visible.length > 0 && <div className="industry-cards">{visible.map(task => {
      const title = sourceDisplay(task);
      const info = sourceInfo(task);
      const noSession = task.remoteOnly && !task.sessionTaskId;
      return <article className="industry-company" key={task.id} id={'task-card-'+task.id} tabIndex={-1}>
        <div className="company-top">
          <span className="company-monogram"><FileText size={16}/></span>
          <span className="card-meta" title={info}>{info}</span>
          <span className={'task-status ' + task.status}>{statusLabel(task)}</span>
        </div>
        <h2 title={title}>{title}</h2>
        <ReportRetry task={task}/>
        {!task.error && ['failed','interrupted'].includes(task.status) && <RepairButton area="material" task={task} hasRetry message={tr("资料处理未完成")}/>}
        {task.error && <div className="industry-error" role="alert">{displayError(task.error)}<RepairButton area="material" task={task} hasRetry/></div>}
        <p className="card-caption">{tr("目录：")}{task.internal.directoryName ?? tr("内部解析资料（历史）")}</p>
        {(task.publication?.url || task.publication?.minutesUrl || task.publication?.sourceMaterialUrl) && <div className="material-actions">
          {task.publication?.url && <a className="material-action material-action-primary" href={task.publication.url} target="_blank" rel="noreferrer">{tr("逐字稿")}<ArrowUpRight size={15}/></a>}
          {task.publication?.minutesUrl && <a className="material-action" href={task.publication.minutesUrl} target="_blank" rel="noreferrer">{tr("会议纪要")}<ArrowUpRight size={15}/></a>}
          {task.publication?.sourceMaterialUrl && <a className="material-action" href={task.publication.sourceMaterialUrl} target="_blank" rel="noreferrer">{tr("原始资料")}<ArrowUpRight size={15}/></a>}
        </div>}
        <ReportDelivery url={task.publication?.url} label={tr("逐字稿")} notification={task.notification}/>
        <ReportDelivery url={task.publication?.minutesUrl} label={tr("纪要")}/>
        {task.notification?.status === 'sent' && task.notification.notice && <p className="card-caption notification-redirect-notice" role="status">{task.notification.notice}</p>}
        {task.notification?.status === 'failed' && <div className="card-alert" role="alert"><AlertCircle size={15}/><span>{displayError(task.notification.error)}</span><div className="card-alert-actions"><NotificationRetry task={task} base="internal-materials" onRepair={onFixNotification} onUpdated={value => internalMaterialsStore.replaceItem(key, value.id, value)}/></div></div>}
        <footer className="document-card-footer">
          <button disabled={noSession} title={noSession ? tr('此资料没有本机 AI 会话记录') : undefined} onClick={() => onOpen(task.sessionTaskId ? { ...task, id: task.sessionTaskId, nativeSession: true } : task)}>{tr("AI 会话详情 ↗")}</button>
          {task.status==='failed'&&task.error==='内部资料尚未完成信息库增量同步'&&<button disabled={Boolean(reconciling) || retrying?.has(task.id)} onClick={()=>reconcile(task)}>{reconciling===task.id?tr('核对中…'):tr('核对已完成结果')}</button>}
          {['failed', 'interrupted'].includes(task.status) && <button type="button" disabled={retrying?.has(task.id) || reconciling===task.id} onClick={() => onRetry(task)}>{retrying?.has(task.id) ? tr('提交中…') : retryLabel(task)}</button>}
          <button type="button" className="document-delete" aria-label={tr('删除其他资料：')+title} title={tr("删除其他资料")} onClick={()=>setDeleting(task)}><Trash2 size={15}/></button>
        </footer>
      </article>;
    })}</div>}
    {!pending && visible.length === 0 && <div className="industry-empty">
      <FileText size={32}/><h2>{restricted ? tr('绑定飞书后可查看其他资料') : query ? tr('没有匹配的其他资料') : tr('从第一份录音或内部文档开始')}</h2>
      {!query && <p>{tr("支持本地文件路径或网络链接，解析完成后保存飞书逐字稿及会议纪要。")}</p>}
    </div>}
    {deleting&&<DocumentDeleteModal kind="internal" target={deleting.id} title={sourceDisplay(deleting)} scope={config?.documentScope} onClose={()=>setDeleting(null)} onRebind={()=>{setDeleting(null);onRebind?.();}} onDeleted={async()=>{const id=deleting.id;setDeleting(null);internalMaterialsStore.removeItem(key,id);await internalMaterialsStore.reload(key,loaders);}}/>}
  </section>;
}
