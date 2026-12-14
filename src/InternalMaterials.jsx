import { DocumentDeleteModal } from './DocumentDeleteModal.jsx';
import { StorageLocation } from './StorageLocation.jsx';
import { StorageOverview } from './StorageOverview.jsx';
import { NotificationRetry } from './NotificationRetry.jsx';
import React, { useEffect, useState } from 'react';
import { AlertCircle, ArrowUpRight, FileText, LoaderCircle, RefreshCw, Trash2 } from 'lucide-react';
import { createTabStore } from './tab-store.mjs';
import { useTabEntry, useTabPolling } from './use-tab-store.js';
import { DEFAULT_MATERIAL_DIRECTORY, isDefaultMaterialDirectory } from '../server/material-directory-names.mjs';
import { DEFAULT_FEISHU_ROOT_NAME } from '../server/product.mjs';

async function api(path, options = {}) {
  const response = await fetch('/api/internal-materials' + path, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...options.headers },
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? '请求失败');
  return body;
}

const statusLabel = task => task.status === 'running' && task.stage === 'waiting_save'
  ? '等待保存' : task.status === 'running' && task.stage === 'saving' ? '正在保存'
  : ({ ready: '已完成', failed: '失败', interrupted: '已中断', running: '解析中', queued: '排队中' })[task.status] ?? task.status;



function sourceDisplay(task) {
  const deliveredTitle = task.publication?.sourceTitle?.trim();
  if (deliveredTitle) return deliveredTitle;
  const label = task.internal.sourceLabel ?? '';
  if (task.internal.sourceType === 'url' && /^[A-Za-z0-9_-]{20,}$/.test(label)) return '网络资料';
  return label || (task.internal.sourceType === 'url' ? '网络资料' : '本地资料');
}

function sourceHost(task) {
  if (task.internal.sourceType !== 'url') return '';
  try { return new URL(task.internal.source).hostname; } catch { return ''; }
}

// One shared store keyed by application, account, root and materials folder.
export const internalMaterialsStore = createTabStore();
const scopeKey = config => JSON.stringify(['internal',config?.cacheSession,config?.publicationScope,config?.internalDirectoryName ?? DEFAULT_MATERIAL_DIRECTORY]);
const loaders = {
  cached: () => api(''),
  sync: ({ force }) => api('?refresh=true' + (force ? '&force=true' : '')),
};

export function InternalMaterials({ restricted, requireFeishu, initialIntent, config, onConfigChanged, onCreate, onOpen, onRebind, onRetry, onFixNotification, notificationRevision, focusRequest }) {
  const [query, setQuery] = useState('');
  const [editingDirectory, setEditingDirectory] = useState(initialIntent === 'internal-directory');
  const [directoryName, setDirectoryName] = useState(config?.internalDirectoryName ?? DEFAULT_MATERIAL_DIRECTORY);
  const [savingDirectory, setSavingDirectory] = useState(false);
  const [error, setError] = useState('');
  const configuredDirectory = config?.internalDirectoryName ?? DEFAULT_MATERIAL_DIRECTORY;
  const [reconciling,setReconciling]=useState(null),[deleting,setDeleting]=useState(null);
  const key = restricted ? null : scopeKey(config);
  const state = useTabEntry(internalMaterialsStore, key, loaders);
  const items = state.items.filter(task => task.internal);
  const active = items.some(task => ['running', 'queued'].includes(task.status));
  useTabPolling(internalMaterialsStore, key, loaders, active ? 4000 : 30000);
  useEffect(() => { if (!restricted && notificationRevision) internalMaterialsStore.reload(key, loaders); }, [notificationRevision]);
  useEffect(() => { if (focusRequest) setQuery(''); }, [focusRequest]);

  async function saveDirectory(event) {
    event.preventDefault();
    if (savingDirectory) return;
    setSavingDirectory(true);
    try {
      const value = await api('/settings', { method: 'PUT', body: JSON.stringify({ directoryName }) });
      onConfigChanged?.(value.directoryName); setEditingDirectory(false);
    } catch (cause) { setError(cause.message); }
    finally { setSavingDirectory(false); }
  }
  async function reconcile(task){
    if(reconciling)return;setReconciling(task.id);setError('');
    try{const value=await api('/'+task.id+'/reconcile',{method:'POST'});internalMaterialsStore.replaceItem(key,value.id,value);}catch(error){setError(error.message);}finally{setReconciling(null);}
  }
  const banner = error || state.syncError || state.error;
  const refresh = () => { if (restricted) return requireFeishu('read'); setError(''); return internalMaterialsStore.refresh(key, loaders); };
  // No cache yet but a remote refresh is running: keep the placeholder so the
  // empty state never claims "nothing here" while the directory scan is in flight.
  const pending = !items.length && (state.status !== 'ready' || Boolean(state.syncing));
  const visible = items.filter(task =>
    task.direction.toLowerCase().includes(query.toLowerCase())
    || sourceDisplay(task).toLowerCase().includes(query.toLowerCase())
    || task.internal.source.toLowerCase().includes(query.toLowerCase()));

  return <section className="industry-content">
    <p className="industry-eyebrow">RESEARCH MATERIALS / 03</p>
    <div className="industry-heading">
      <div><h1>其他资料</h1><p>导入现有报告、录音、会议纪要、智能聚合到【全量信息】</p></div>
      <button className="primary" onClick={onCreate}><FileText size={17}/>导入和解析其他资料</button>
    </div>
    <StorageOverview pathLabel="存储位置" path={restricted ? '绑定飞书后可查看' : config?.feishuRoot?.locations?.internal?.url || '飞书云盘 / '+(config?.feishuRoot?.rootName ?? DEFAULT_FEISHU_ROOT_NAME)+(isDefaultMaterialDirectory(configuredDirectory)?' / 公司追踪':'')+' / '+configuredDirectory} description="沿用已有目录 · 下设原始资料、逐字稿和会议纪要 · 本地文件上传上限 100 MB" syncedAt={state.syncedAt} action={<>{!restricted && <StorageLocation config={config} category="internal"/>}{!config?.feishuRoot?.locations?.internal && <button className="secondary" onClick={() => requireFeishu('internal-directory', () => {setDirectoryName(configuredDirectory);setEditingDirectory(true);})}>设置目录</button>}</>}>
      {editingDirectory && <form className="material-directory-settings" onSubmit={saveDirectory}>
        <label>其他资料目录名称<input required maxLength={120} value={directoryName} onChange={event => setDirectoryName(event.target.value)} disabled={savingDirectory}/></label>
        <small>只更新工作台的存储设置，不改名或移动已有飞书目录和文件。</small>
        <div><button className="primary" disabled={savingDirectory}>{savingDirectory ? '保存中…' : '保存目录'}</button> <button type="button" className="secondary" disabled={savingDirectory} onClick={() => setEditingDirectory(false)}>取消</button></div>
      </form>}
    </StorageOverview>
    <div className="industry-toolbar">
      <label className="industry-search"><input aria-label="搜索其他资料" placeholder="搜索其他资料" value={query} onChange={event => setQuery(event.target.value)}/></label>
      <button className="secondary" onClick={refresh} disabled={Boolean(state.syncing)} aria-busy={Boolean(state.syncing)}><RefreshCw size={15} className={state.syncing ? 'spin' : ''}/>刷新</button>
    </div>
    {banner && <div className="industry-error" role="alert"><AlertCircle size={17}/>{banner}<button onClick={refresh}>重试同步</button></div>}
    {pending && <div className="industry-empty"><LoaderCircle className="spin"/>正在读取其他资料…</div>}
    {items.length > 0 && <div className="industry-cards">{visible.map(task => <article className="industry-company" key={task.id} id={'task-card-'+task.id} tabIndex={-1}>
      <div className="company-top"><span className="company-monogram"><FileText size={18}/></span><span className={'task-status ' + task.status}>{statusLabel(task)}</span></div>
      <h2 title={sourceDisplay(task)}>{sourceDisplay(task)}</h2>
      <p className="card-meta">{task.remoteOnly ? '飞书历史逐字稿' : task.internal.sourceType === 'local' ? '本地文件' : `网络资料${sourceHost(task) ? ` · ${sourceHost(task)}` : ''}`}{task.internal.fileSize != null ? ` · ${(task.internal.fileSize / 1024 / 1024).toFixed(1)} MB` : ''}</p>
      <div className="company-dimensions"><span>{task.remoteOnly ? '云端文档' : task.internal.uploadEligible ? '原始资料可上传' : task.internal.sourceType === 'local' ? '原始材料超过上传上限' : '保留原始链接'}</span></div>
      {task.error && <div className="industry-error" role="alert">{task.error}</div>}
      <p className="card-caption">目录：{task.internal.directoryName ?? "内部解析资料（历史）"}</p>
      {(task.publication?.url || task.publication?.minutesUrl || task.publication?.sourceMaterialUrl) && <div className="material-actions">
        {task.publication?.url && <a className="material-action material-action-primary" href={task.publication.url} target="_blank" rel="noreferrer">逐字稿<ArrowUpRight size={15}/></a>}
        {task.publication?.minutesUrl && <a className="material-action" href={task.publication.minutesUrl} target="_blank" rel="noreferrer">会议纪要<ArrowUpRight size={15}/></a>}
        {task.publication?.sourceMaterialUrl && <a className="material-action" href={task.publication.sourceMaterialUrl} target="_blank" rel="noreferrer">原始资料<ArrowUpRight size={15}/></a>}
      </div>}
      {task.notification?.status === 'sent' && <><p className="card-caption">飞书机器人已通知</p>{task.notification.notice && <p className="card-caption notification-redirect-notice" role="status">{task.notification.notice}</p>}</>}
      {task.notification?.status === 'failed' && <div className="card-alert" role="alert"><AlertCircle size={15}/><span>{task.notification.error}</span><div className="card-alert-actions"><NotificationRetry task={task} base="internal-materials" onRepair={onFixNotification} onUpdated={value => internalMaterialsStore.replaceItem(key, value.id, value)}/></div></div>}
      <footer className="document-card-footer">
        <button disabled={task.remoteOnly} title={task.remoteOnly ? '此资料没有本机 AI 会话记录' : undefined} onClick={() => onOpen(task)}>AI 会话详情 ↗</button>
        {task.status==='failed'&&task.error==='内部资料尚未完成信息库增量同步'&&<button disabled={Boolean(reconciling)} onClick={()=>reconcile(task)}>{reconciling===task.id?'核对中…':'核对已完成结果'}</button>}
        {['failed', 'interrupted'].includes(task.status) && <button onClick={() => onRetry(task)}>重试</button>}
        <button type="button" className="document-delete" aria-label={'删除其他资料：'+sourceDisplay(task)} title="删除其他资料" onClick={()=>setDeleting(task)}><Trash2 size={15}/></button>
      </footer>
    </article>)}</div>}
    {!pending && items.length === 0 && <div className="industry-empty">
      <FileText size={32}/><h2>{restricted ? '绑定飞书后可查看其他资料' : query ? '没有匹配的其他资料' : '从第一份录音或内部文档开始'}</h2>
      <p>支持本地文件路径或网络链接；解析完成后保存飞书逐字稿及会议纪要。</p>
    </div>}
    {deleting&&<DocumentDeleteModal kind="internal" target={deleting.id} title={sourceDisplay(deleting)} scope={config?.documentScope} onClose={()=>setDeleting(null)} onRebind={()=>{setDeleting(null);onRebind?.();}} onDeleted={async()=>{const id=deleting.id;setDeleting(null);internalMaterialsStore.removeItem(key,id);await internalMaterialsStore.reload(key,loaders);}}/>}
  </section>;
}
