import { DocumentDeleteModal } from './DocumentDeleteModal.jsx';
import { ChoiceGroup } from './ChoiceGroup.jsx';
import { Topics } from './Topics.jsx';
import { Settings } from './Settings.jsx';
import { RegistryUpdateNotice } from './RegistryUpdateNotice.jsx';
import { LarkCliSetup } from './LarkCliSetup.jsx';
import { pickHostFile } from './host-file-picker.mjs';
import { internalMaterialPrompt } from '../server/internal-material-prompt.mjs';
import { DEFAULT_MATERIAL_DIRECTORY, materialSourceNames } from '../server/material-directory-names.mjs';
import { withReportFormat } from '../server/report-format.mjs';
import { BriefingReportCards, Briefings, briefingActionLabel } from './Briefings.jsx';
import { DEFAULT_FEISHU_ROOT_NAME } from '../server/product.mjs';
import { InternalMaterials } from './InternalMaterials.jsx';
import { briefingPrompt } from './briefing-prompt.mjs';
import React, { useEffect, useRef, useState } from 'react';
import { Library, Plus, Search, ArrowUpRight, RefreshCw, X, Sparkles, LoaderCircle, Folder, Building2, Check, AlertCircle, Download, FileText, GitCompare, Settings as SettingsIcon, Trash2, History } from 'lucide-react';
import { DEFAULT_RESEARCH_SOURCE } from '../server/industry-defaults.mjs';
import { analysisDefaultPrompt, cleanAnalysisTitle } from '../server/analysis-defaults.mjs';
import { hostOrigin } from './host-origin.mjs';
import './industry.css';
import './industry-binding.css';
import './analysis.css';
async function api(path, options = {}) { const r = await fetch('/api' + path, { ...options, headers: { 'Content-Type': 'application/json', ...options.headers } }); const value = await r.json(); if (!r.ok) throw new Error(value.error ?? '请求失败'); return value; }
const time = value => new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Shanghai' }).format(new Date(value));
const status = t => t.status === 'running' && t.stage === 'dispatch' ? '等待发送重试 Prompt' :
  t.status === 'running' && t.stage === 'waiting_save' ? '等待保存' :
  t.status === 'running' && t.stage === 'saving' ? '正在保存' :
  ({ ready: '已完成', failed: '失败', interrupted: '已中断', running: '调研中', queued: '排队中' })[t.status] ?? t.status;
// Card badges stay short: a report that no local task can be matched to is simply published.
const cardStatus = item => item.status ? status(item) : '已发布';
const START_COMPANY_TRACKING = '启动公司追踪';
const briefingViews = { daily: '历史日报', weekly: '历史周报' };
const isBriefingView = view => Object.hasOwn(briefingViews, view);
const companyViews = [
  ['library', '全量信息', Library],
  ['analysis', '友商分析', GitCompare],
  ['internal', '其他资料', FileText],
];
const taskIdFromHash = () => location.hash.slice(1).split('/')[0];
const taskIdPattern = /^[a-f0-9-]{36}$/;
function initialView() {
  const view = new URLSearchParams(location.search).get('view');
  if (['topic', 'history', 'settings'].includes(view) || isBriefingView(view) || companyViews.some(([key]) => key === view)) return view;
  // Old hash-only task links still return to the library when closed.
  return taskIdPattern.test(taskIdFromHash()) ? 'library' : 'topic';
}
export function IndustryApp({ BindingModal, RootModal, Conversation }) {
  const [config, setConfig] = useState(null), [binding, setBinding] = useState(null), [tab, setTab] = useState(initialView);
  const configRevision = useRef(0);
  const [companyCatalog, setCompanyCatalog] = useState(null);
  const catalogRevision = useRef(0);
  async function changeCompanyOption(name, method, includeDocuments = false) {
    const { companies } = await api('/industry/company-options' + (includeDocuments ? '?includeDocuments=true' : ''), { method, body: JSON.stringify({ name }) });
    catalogRevision.current++;
    if (includeDocuments) {
      setCompanyCatalog(current => current?.filter(value => value !== name) ?? null);
      void loadCompanyCatalog();
    } else {
      setCompanyCatalog(companies);
    }
    return companies;
  }
  const [companies, setCompanies] = useState([]), [tasks, setTasks] = useState([]), [cursor, setCursor] = useState(null), [query, setQuery] = useState('');
  const [reports, setReports] = useState([]), [analysisTasks, setAnalysisTasks] = useState([]), [reportsSyncedAt, setReportsSyncedAt] = useState(null);
  const [loading, setLoading] = useState(true), [error, setError] = useState(''), [modal, setModal] = useState(''), [selected, setSelected] = useState(null), [resumeModal, setResumeModal] = useState('');
  const [scheduleKind, setScheduleKind] = useState(null);
  const [notificationTarget, setNotificationTarget] = useState(null), [notificationRevision, setNotificationRevision] = useState(0);
  const [cardTarget,setCardTarget]=useState(null),[deletingCompany,setDeletingCompany]=useState(null),[deletingAnalysis,setDeletingAnalysis]=useState(null);
  async function navigateBlockingTask(item,conversation=false) {
    setModal('');setResumeModal('');setNotificationTarget(null);setError('');
    try {
      const {task}=await api('/tasks/'+item.id);
      if(conversation){open(task);return;}
      setSelected(null);location.hash='';setQuery('');setFilter('all');
      setTab(task.briefing?.kind??(task.topic?'topic':task.internal?'internal':'history'));
      setTasks(items=>[task,...items.filter(t=>t.id!==task.id)]);
      setCardTarget({id:task.id,at:Date.now()});
    }catch(error){setError(error.message);}
  }
  useEffect(()=>{
    if(!cardTarget)return;
    let observer,timer,highlight;
    const find=()=>{
      const element=document.getElementById('task-card-'+cardTarget.id);
      if(!element)return false;
      element.scrollIntoView({block:'center',behavior:'auto'});element.focus({preventScroll:true});element.classList.add('task-card-target');
      highlight=setTimeout(()=>element.classList.remove('task-card-target'),5000);observer?.disconnect();clearTimeout(timer);return true;
    };
    if(!find()){observer=new MutationObserver(find);observer.observe(document.querySelector('.industry-main'),{childList:true,subtree:true});timer=setTimeout(()=>{observer.disconnect();setError('未找到对应卡片，请从历史 AI 任务打开该会话');},10000);}
    return()=>{observer?.disconnect();clearTimeout(timer);clearTimeout(highlight);document.getElementById('task-card-'+cardTarget.id)?.classList.remove('task-card-target');};
  },[cardTarget]);
  function repairNotification(task) { setNotificationTarget(task); setModal('binding-repair'); }
  async function notificationRepaired() {
    if (!notificationTarget) return;
    const base = notificationTarget.topic ? 'topics' : notificationTarget.internal ? 'internal-materials' : 'briefings';
    try { const value = await api('/' + base + '/' + notificationTarget.id + '/notify', {method:'POST',body:'{}'}); if (value.notification?.status !== 'sent') setError(value.notification?.error || '权限确认后通知仍未发送，请重试'); } catch(e) { setError(e.message); }
    setNotificationRevision(v=>v+1); setNotificationTarget(null); setModal('');
  }
  const [filter, setFilter] = useState('all');
  const [refreshing, setRefreshing] = useState(false), [syncError, setSyncError] = useState(''), [syncNotice, setSyncNotice] = useState(''), [reportSyncError, setReportSyncError] = useState(''), [syncedAt, setSyncedAt] = useState(null);
  const syncLock = useRef(false), libraryRevision = useRef(0), hasLibraryResult = useRef(false);
  const reportSyncLock = useRef(false), reportRevision = useRef(0), hasReportResult = useRef(false), taskLock = useRef(false);
  // Everything below reads the local cache only. Remote refreshes are explicit
  // (mount, manual button) or on a 60s TTL, never on a 4s timer.
  async function loadConfig() {
    const revision = ++configRevision.current;
    try { const next = await api('/config'); if (revision === configRevision.current) setConfig(next); }
    catch (e) { if (revision === configRevision.current) setError(e.message); }
  }
  async function loadTasks() {
    if (taskLock.current) return null;
    taskLock.current = true;
    try {
      const t = await api('/tasks?limit=100');
      setTasks(old => [...t.items, ...old.filter(v => !t.items.some(n => n.id === v.id))]); setCursor(old => old ?? t.nextCursor);
      return t.items;
    } catch (e) { setError(e.message); return null; } finally { taskLock.current = false; }
  }
  async function loadAnalysisCards() {
    const revision = reportRevision.current;
    try { const r = await api('/analysis/reports'); if (revision === reportRevision.current && !reportSyncLock.current) { setReports(r.reports.map(item => ({ ...item, title: cleanAnalysisTitle(item.title) }))); setAnalysisTasks(r.tasks ?? []); } } catch (e) { setReportSyncError(e.message); }
  }
  async function loadIndex() {
    const revision = libraryRevision.current, reportVersion = reportRevision.current;
    const [library, analysis] = await Promise.allSettled([api('/industry/library'), api('/analysis/reports')]);
    if (library.status === 'fulfilled' && ((!syncLock.current && revision === libraryRevision.current) || !hasLibraryResult.current)) { hasLibraryResult.current = true; setCompanies(library.value.companies); setSyncedAt(library.value.syncedAt ?? null); }
    if (analysis.status === 'fulfilled' && ((!reportSyncLock.current && reportVersion === reportRevision.current) || !hasReportResult.current)) { hasReportResult.current = true; setReports(analysis.value.reports.map(item => ({ ...item, title: cleanAnalysisTitle(item.title) }))); setAnalysisTasks(analysis.value.tasks ?? []); setReportsSyncedAt(analysis.value.syncedAt ?? null); }
    if (library.status === 'rejected') setError(library.reason.message);
    if (analysis.status === 'rejected') setError(analysis.reason.message);
  }
  async function loadCompanyCatalog({ reportError = true } = {}) {
    const revision = catalogRevision.current;
    try {
      const { companies } = await api('/industry/company-options');
      if (revision === catalogRevision.current) setCompanyCatalog(companies);
    } catch (e) {
      if (!reportError) throw e;
      if (revision === catalogRevision.current) setError(e.message);
    }
  }
  async function load() {
    try { await Promise.all([loadConfig(), loadIndex(), loadTasks(), loadCompanyCatalog()]); } finally { setLoading(false); }
  }
  async function refreshCompanies() {
    if (syncLock.current) return '索引正在读取，请稍后重试';
    syncLock.current = true; const revision=++libraryRevision.current; setRefreshing(true);
    try { const l = await api('/industry/library?refresh=true'); if(revision!==libraryRevision.current)return '目录设置已变化，请重试'; hasLibraryResult.current = true; setCompanies(l.companies); setSyncedAt(l.syncedAt ?? null); setSyncError(''); return ''; }
    catch (e) { if(revision===libraryRevision.current)setSyncError(e.message); return e.message; }
    finally { syncLock.current = false; setRefreshing(false); }
  }
  async function refreshReports() {
    if (reportSyncLock.current) return '分析报告正在读取，请稍后重试';
    reportSyncLock.current = true; const revision=++reportRevision.current; setRefreshing(true);
    try { const r = await api('/analysis/reports?refresh=true'); if(revision!==reportRevision.current)return '目录设置已变化，请重试'; hasReportResult.current = true; setReports(r.reports.map(item => ({ ...item, title: cleanAnalysisTitle(item.title) }))); setAnalysisTasks(r.tasks ?? []); setReportsSyncedAt(r.syncedAt ?? null); setReportSyncError(''); return ''; }
    catch (e) { if(revision===reportRevision.current)setReportSyncError(e.message); return e.message; }
    finally { reportSyncLock.current = false; setRefreshing(false); }
  }
  async function retryFailedReads() {
    const reads = [];
    if (syncError) reads.push(refreshCompanies());
    if (reportSyncError) reads.push(refreshReports());
    if (!reads.length) return '当前没有待重试的索引读取错误；其他操作错误请返回原页面处理或查看平台日志。';
    const failures = (await Promise.all(reads)).filter(Boolean);
    return failures.length ? `读取仍未恢复：${failures.join('；')}` : '索引读取已恢复，对应错误横幅已清除。';
  }
  const freshWithin = value => Boolean(value) && Number.isFinite(Date.parse(value)) && Date.now() - Date.parse(value) < 60000;
  // Entering a tab reuses its cache within 60s; only an explicit refresh forces a remote read.
  function enterLibrary() { if (!freshWithin(syncedAt)) refreshCompanies(); }
  function enterAnalysis() { if (!freshWithin(reportsSyncedAt)) refreshReports(); }
  async function refreshBinding() { try { const b = await api('/feishu-binding'); setBinding(b); return b; } catch (e) { setError(e.message); return null; } }
  useEffect(() => { load(); refreshCompanies(); refreshReports(); refreshBinding(); }, []);
  const tasksRef = useRef(tasks); tasksRef.current = tasks;
  useEffect(() => {
    let live = true, timer = null;
    const terminal = ['ready', 'failed', 'interrupted'];
    const tick = async () => {
      if (!live) return;
      const active = tasksRef.current.some(t => ['running', 'queued'].includes(t.status));
      if (!document.hidden) {
        const before = tasksRef.current, items = await loadTasks();
        if (items?.some(item => item.analysis && !before.some(old => old.id === item.id && old.status === item.status && old.updatedAt === item.updatedAt))) loadAnalysisCards();
        // A finished task may have written documents, so re-read the local index once.
        if (items?.some(item => terminal.includes(item.status) && before.some(old => old.id === item.id && ['running', 'queued'].includes(old.status)))) loadIndex();
      }
      timer = setTimeout(tick, active ? 4000 : 30000);
    };
    timer = setTimeout(tick, 4000);
    const resume = () => { if (!document.hidden && live) loadTasks(); };
    document.addEventListener('visibilitychange', resume);
    return () => { live = false; clearTimeout(timer); document.removeEventListener('visibilitychange', resume); };
  }, []);
  const detailRevision = useRef(0);
  useEffect(() => {
    let live = true;
    const sync = () => {
      if (document.hidden) return;
      const id = taskIdFromHash();
      if (!taskIdPattern.test(id)) { setSelected(null); return; }
      const revision = detailRevision.current;
      const isCurrent = () => live && taskIdFromHash() === id && revision === detailRevision.current;
      api('/tasks/' + id).then(({ task }) => { if (isCurrent()) setSelected(task); }).catch(e => { if (isCurrent()) setError(e.message); });
    };
    sync(); window.addEventListener('hashchange', sync);
    const timer = setInterval(sync, 2000);
    return () => { live = false; clearInterval(timer); window.removeEventListener('hashchange', sync); };
  }, []);
  function legacyReportSaved(task) {
    if (taskIdFromHash() !== task.id) return;
    // A poll started before the save completed must not restore the old save control.
    detailRevision.current++;
    setSelected(current => current?.id === task.id ? {
      ...current, ...task,
      report: task.report ?? current.report,
      legacyFeishuSave: task.legacyFeishuSave ?? current.legacyFeishuSave,
    } : current);
  }
  useEffect(() => { const receive = e => { const origin = hostOrigin(document.referrer, new URLSearchParams(location.search).get('hostOrigin')); if (origin && e.origin === origin && e.source === window.parent && e.data?.type === 'industry-research:show-report' && (e.data.taskId === '' || /^[a-f0-9-]{36}$/.test(e.data.taskId ?? ''))) location.hash = e.data.taskId; }; window.addEventListener('message', receive); return () => window.removeEventListener('message', receive); }, []);
  const [briefingNotice, setBriefingNotice] = useState('');
  const open = t => { setCardTarget(null); setSelected(t); location.hash = t.id; };
  const companyTracked = ({autoBriefings, ...task}) => {
    const names = status => [['daily','日报'],['weekly','周报']].filter(([key]) => autoBriefings?.[key] === status).map(([,label]) => label).join('、');
    const enabled = names('enabled'), unconfirmed = names('unconfirmed');
    setBriefingNotice([enabled && `已启用公司${enabled}定时追踪。`, unconfirmed && `本次调研已提交，但未确认启用公司${unconfirmed}；可在对应的追踪设置中手动开启。`].filter(Boolean).join(''));
    setModal(''); open(task); load();
  };
  const back = () => { setCardTarget(null); setSelected(null); location.hash = ''; load(); };
  async function begin() { if (config?.cloudOnly) { const b = await refreshBinding(); if (!b) return; if (!b.bound) { setResumeModal('research'); setModal('binding'); return; } } setModal('research'); }
  async function schedule(kind) {
    const b = config?.cloudOnly ? await refreshBinding() : null;
    if (config?.cloudOnly && !b) return;
    setScheduleKind(kind);
    if (b && !b.bound) { setResumeModal('schedule'); setModal('binding'); return; }
    setModal('schedule');
  }
  async function beginInternal() { if (config?.cloudOnly) { const b = await refreshBinding(); if (!b) return; if (!b.bound) { setResumeModal('internal-research'); setModal('binding'); return; } } setModal('internal-research'); }
  async function beginAnalysis() {
    if (!config?.analysisAvailable) { setError('友商分析需要在 DSH 原生会话中运行并保存到飞书'); return; }
    if (companies.filter(c => c.url).length < 2) { setError('至少需要 2 家已有全量信息报告的公司'); return; }
    if (config?.cloudOnly) { const b = await refreshBinding(); if (!b) return; if (!b.bound) { setResumeModal('analysis'); setModal('binding'); return; } }
    setModal('analysis');
  }
  async function retry(t) { try { const value = await api(`/tasks/${t.id}/retry`, { method: 'POST', body: JSON.stringify({ stage: 'research' }) }); open(value); load(); } catch (e) { setError(e.message); } }
  const visible = companies.filter(c => c.name.toLowerCase().includes(query.toLowerCase()));
  const sourceCompanies = companies.filter(c => c.url);
  const analysisCards = [...analysisTasks, ...reports];
  const visibleAnalysis = analysisCards.filter(r => [r.title, ...(r.companies ?? []), ...(r.dimensions ?? [])].join(' ').toLowerCase().includes(query.toLowerCase()));
  const history = tasks.filter(t => !t.briefing && !t.internal && !t.topic && t.direction.includes(query) && (filter === 'all' || t.status === filter));
  const briefingConfig = config?.publicationScopePending ? null : config;
  const companyTab = tab === 'history' || isBriefingView(tab) ? 'library' : tab;
  const companyView = companyViews.find(([key]) => key === companyTab);
  const hasLocalLegacyReport = selected?.cloudOnly === false && selected.legacyFeishuSave && typeof selected.report?.markdown === 'string';
  const pageName = selected ? 'AI 会话' : ({ topic: '专题追踪', settings: '设置', history: '历史 AI 任务' })[tab] ?? (isBriefingView(tab) ? briefingViews[tab] : companyView?.[1]);
  function navigate(next) {
    back();
    setTab(next);
    setQuery('');
    if (next === 'library') enterLibrary();
    if (next === 'analysis') enterAnalysis();
  }
  const pageIntro = tab === 'library' ? '追踪公司最新信息，自动聚合总库，长期沉淀信息库。' : tab === 'analysis' ? '定制比较方式，对比公司差距' : '每一次调研都有迹可循，随时回到原生会话继续探索。';
  const primaryLabel = tab === 'analysis' ? '新建友商分析' : START_COMPANY_TRACKING;
  const primaryDisabled = tab === 'analysis' && (!config?.analysisAvailable || sourceCompanies.length < 2);
  return <div className="industry-shell">
    <aside className="industry-sidebar">
      <a className="industry-brand" href="#" onClick={back}><span>研</span>信息追踪平台</a>
      <RegistryUpdateNotice/>
      <div className="side-caption" id="industry-nav-label">研究空间</div>
      <nav className="industry-workbench-nav" aria-labelledby="industry-nav-label">
        <ul role="list">
          <li><button type="button" aria-current={!selected && tab === 'topic' ? 'page' : undefined} onClick={() => navigate('topic')}><Search size={18} aria-hidden="true"/>专题追踪</button></li>
          <li>
            <button type="button" id="industry-company-nav-label" aria-current={!selected && companyView ? 'true' : undefined} onClick={() => navigate('library')}><Building2 size={18} aria-hidden="true"/>公司追踪</button>
            <ul role="list" aria-labelledby="industry-company-nav-label" className="industry-company-nav">
              {companyViews.map(([key, label, Icon]) => <li key={key}>
                <button type="button" aria-current={!selected && companyTab === key ? 'page' : undefined} onClick={() => navigate(key)}>
                  <Icon size={16} aria-hidden="true"/>{label}{key === 'library' ? <span>{companies.length}</span> : key === 'analysis' ? <span>{analysisCards.length}</span> : null}
                </button>
              </li>)}
            </ul>
          </li>
        </ul>
      </nav>
      <div className="industry-side-bottom">
        <a className="industry-star-link" href="https://github.com/zaki-zeyi/dsh-industry-research" target="_blank" rel="noopener noreferrer">🌟点个Star支持一下</a>
        <div><span className="live-dot"/>定制化全网追踪信息，每日自动聚合总库，沉淀个人情报库。</div>
        <small>DSH · Industry Research</small>
      </div>
    </aside>
    <main className="industry-main"><header className="industry-top"><span>信息追踪平台 <i>/</i> {pageName}</span><div>{binding?.bound ? <><span className="industry-binding-summary" role="status" aria-label={`已绑定飞书：${binding.userName || '当前账号'}${binding.appName ? `，当前应用：${binding.appName}` : ''}`}><strong>已绑定：{binding.userName || '当前账号'}</strong>{binding.appName && <small>{binding.appName}</small>}</span><button onClick={() => setModal('binding-replace')}>更换应用</button><button onClick={() => setModal('binding-rebind')}>重新绑定</button></> : <button onClick={() => setModal('binding-bind')}>绑定飞书</button>}<button onClick={() => setModal('root')}><Folder size={14}/>设置飞书根目录</button><button aria-label="设置" title="设置" onClick={() => { back(); setTab('settings'); }}><SettingsIcon size={17}/>设置</button></div></header>
    {briefingNotice && <div className="industry-demo" role="status">{briefingNotice} <button className="industry-icon" aria-label="关闭定时追踪提示" onClick={() => setBriefingNotice('')}><X size={16}/></button></div>}
    {binding?.operation?.status==='failed' && <div className="industry-error" role="alert">所选应用已保留，但个人授权尚未完成。{binding.operation.error}</div>}
    {(syncError || reportSyncError || error) && <div className="industry-error" role="alert"><AlertCircle size={17}/>{syncError || reportSyncError || error}<button onClick={() => setModal('cli-setup')}>检查飞书环境</button><button aria-label="关闭错误" onClick={() => { setError(''); setSyncError(''); setReportSyncError(''); }}><X size={16}/></button></div>}
    {syncNotice && <div className="industry-success" role="status"><Check size={17}/>{syncNotice}<button aria-label="关闭提示" onClick={() => setSyncNotice('')}><X size={16}/></button></div>}
    {selected ? <section className="industry-content">
      <button className="secondary" onClick={back}>← 返回工作台</button>
      <div className="industry-heading"><div><p className="industry-eyebrow">RESEARCH SESSION</p><h1>{selected.direction}</h1><p>{status(selected)} · {time(selected.createdAt)}</p></div>
        {!hasLocalLegacyReport && ['failed', 'interrupted'].includes(selected.status) && <button className="primary" onClick={() => retry(selected)}>重试任务</button>}
      </div>
      {selected.error && <div role="alert" className="industry-error">{selected.error}</div>}
      {hasLocalLegacyReport ? <LegacyReport key={selected.id} task={selected} onSaved={legacyReportSaved}/>
        : selected.nativeSession ? <Conversation task={selected}/>
        : <div className="industry-empty"><Sparkles/><h2>{config?.mode === 'demo' ? '离线流程演示' : '请从 DSH 打开原生会话'}</h2><p>当前任务状态：{status(selected)}。演示不会检索真实资料或上传飞书。</p></div>}
    </section> : tab === 'topic' ? <Topics config={config} onRebind={()=>setModal('binding-rebind')} onOpen={open} onRetry={retry} onFixNotification={repairNotification}/> : tab === 'settings' ? <Settings/> : isBriefingView(tab) ? <Briefings key={tab} focusRequest={cardTarget} kind={tab} config={briefingConfig} onBack={() => navigate('library')} onOpen={open} onRetry={retry} onFixNotification={repairNotification} onRebind={()=>setModal('binding-rebind')} notificationRevision={notificationRevision}/> : tab === 'internal' ? <InternalMaterials onRebind={()=>setModal('binding-rebind')} focusRequest={cardTarget} config={config} onConfigChanged={directoryName => setConfig(current => ({ ...current, internalDirectoryName: directoryName }))} onCreate={beginInternal} onOpen={open} onRetry={retry} onFixNotification={repairNotification} notificationRevision={notificationRevision}/> : <section className="industry-content"><p className="industry-eyebrow">INDUSTRY INTELLIGENCE / {tab === 'analysis' ? '02' : '01'}</p><div className="industry-heading"><div><h1>{pageName}</h1><p>{pageIntro}</p></div><button className="primary" disabled={primaryDisabled} title={primaryDisabled && tab === 'analysis' ? '至少需要 2 家已有全量信息报告的公司' : undefined} onClick={tab === 'analysis' ? beginAnalysis : begin}>{tab === 'analysis' ? <GitCompare size={17}/> : <Plus size={17}/>} {primaryLabel}</button></div>
    {tab === 'library' && <BriefingReportCards config={briefingConfig} onHistory={navigate} onSchedule={schedule} onRetry={retry}/>}
    {['library','history'].includes(tab) && <div role="tablist" aria-label="全量信息视图" className="industry-library-tabs" onKeyDown={event => {
      const keys = ['ArrowLeft','ArrowRight','Home','End']; if (!keys.includes(event.key)) return;
      event.preventDefault(); const next = event.key === 'Home' ? 'library' : event.key === 'End' ? 'history' : tab === 'library' ? 'history' : 'library';
      setTab(next); setQuery(''); event.currentTarget.querySelector('#library-tab-' + next)?.focus();
    }}>{[['library','公司档案'],['history','历史 AI 任务']].map(([value,label]) => <button key={value} id={'library-tab-' + value} role="tab" aria-selected={tab === value} aria-controls="library-panel" tabIndex={tab === value ? 0 : -1} onClick={() => {setTab(value);setQuery('');}}>{label}</button>)}</div>}
    <div id={['library','history'].includes(tab) ? 'library-panel' : undefined} role={['library','history'].includes(tab) ? 'tabpanel' : undefined} aria-labelledby={['library','history'].includes(tab) ? 'library-tab-' + tab : undefined}>
    {config?.mode === 'demo' && <div className="industry-demo">离线演示 · 不执行真实检索或飞书上传；实际调研请在 DSH 中安装本插件。</div>}
    {tab === 'library' && <div className="industry-overview"><div><span>已收录公司</span><strong>{companies.length}<small>家</small></strong></div><div><span>可选公司</span><strong>{companyCatalog?.length ?? '–'}<small>家</small></strong></div><div className="industry-storage"><span><Folder size={14}/>默认存储位置</span><strong>{config?.feishuRoot?.folderUrl ? <a href={config.feishuRoot.folderUrl} target="_blank" rel="noreferrer">指定飞书文件夹 <ArrowUpRight size={14}/></a> : `飞书云盘 / ${config?.feishuRoot?.rootName ?? DEFAULT_FEISHU_ROOT_NAME}`} / 公司追踪 / 全量信息</strong><small>沿用已有目录 · 一个公司一份文档 · 按维度归档 · 来源可追溯{syncedAt && <> · 上次同步 {time(syncedAt)}</>}</small></div></div>}
    {tab === 'analysis' && <div className="industry-overview"><div><span>友商报告</span><strong>{reports.length}<small>份</small></strong></div><div><span>可对比公司</span><strong>{sourceCompanies.length}<small>家</small></strong></div><div className="industry-storage"><span><Folder size={14}/>默认存储位置</span><strong>{config?.feishuRoot?.folderUrl ? <a href={config.feishuRoot.folderUrl} target="_blank" rel="noreferrer">指定飞书文件夹 <ArrowUpRight size={14}/></a> : `飞书云盘 / ${config?.feishuRoot?.rootName ?? DEFAULT_FEISHU_ROOT_NAME}`} / 公司追踪 / 友商分析</strong><small>沿用已有目录 · 严格引用全量信息 · 带原始来源 · 可回到 AI 会话{reportsSyncedAt && <> · 上次同步 {time(reportsSyncedAt)}</>}</small></div></div>}
    <div className="industry-toolbar"><h2>{tab === 'library' ? '公司档案' : tab === 'analysis' ? '分析报告' : '任务记录'} <span>{tab === 'library' ? companies.length : tab === 'analysis' ? analysisCards.length : tasks.length}</span></h2><div><label className="industry-search"><Search size={16}/><input aria-label="搜索" placeholder={tab === 'library' ? '搜索公司名称' : tab === 'analysis' ? '搜索报告、公司或维度' : '搜索任务'} value={query} onChange={e => setQuery(e.target.value)}/></label><button className="industry-icon" aria-label="刷新列表" disabled={refreshing} aria-busy={refreshing} onClick={() => tab === 'analysis' ? refreshReports() : tab === 'library' ? refreshCompanies() : load()}><RefreshCw size={16} className={refreshing ? 'spin' : ''}/></button></div></div>
    {tab === 'history' && <div className="industry-filters">{[['all','全部'],['running','调研中'],['ready','已完成'],['failed','失败'],['interrupted','已中断']].map(([v,l]) => <button className={v === filter ? 'current' : ''} key={v} onClick={() => setFilter(v)}>{l}</button>)}</div>}
    {loading ? <div className="industry-empty"><LoaderCircle className="spin"/>正在读取工作台…</div> : tab === 'library' ? visible.length ? <div className="industry-cards">{visible.map((c,i) => <article className="industry-company" key={c.name}><div className="company-top"><span className={'company-monogram color-' + i % 4}>{c.name.slice(0,1)}</span><span className="company-state">已收录</span></div><a className="company-title" href={c.url} target="_blank" rel="noreferrer">{c.name}<ArrowUpRight size={18}/></a><p>{c.dimensions.length} 个研究维度 · 本次新增 {c.added} 条</p><div className="company-dimensions">{c.dimensions.slice(0,3).map(d => <span key={d}>{d}</span>)}{c.dimensions.length > 3 && <span>+{c.dimensions.length - 3}</span>}</div>{c.conflicts > 0 && <div className="company-conflict"><AlertCircle size={14}/>{c.conflicts} 处信息冲突，请在文档中核对来源</div>}<footer className="document-card-footer"><span>{time(c.updatedAt)}</span><button type="button" className="document-delete" aria-label={'删除公司资料：'+c.name} title="删除公司资料" onClick={()=>setDeletingCompany(c)}><Trash2 size={15}/></button><button disabled={!c.taskId} onClick={() => { if(c.taskId) location.hash=c.taskId; }}>AI 会话 ↗</button></footer></article>)}</div> : <div className="industry-empty"><Building2 size={32}/><h2>{query ? '没有匹配的公司' : '从第一轮调研开始积累'}</h2><p>{query ? '试试其他公司名称。' : '可选择已有公司或新增公司。启动调研后，已完成的公司文档将出现在这里。'}</p>{!query && <button className="secondary" onClick={begin}><Plus size={16}/>{START_COMPANY_TRACKING}</button>}</div> : tab === 'analysis' ? visibleAnalysis.length ? <div className="industry-cards">{visibleAnalysis.map((r,i) => <article className="industry-company analysis-report" key={r.url ?? r.taskId ?? r.title}><div className="company-top"><span className={'company-monogram color-' + i % 4}><GitCompare size={18}/></span><span className={'company-state ' + (r.status ?? 'published')}>{cardStatus(r)}</span></div>{r.url ? <a className="company-title" href={r.url} target="_blank" rel="noreferrer">{r.title}<ArrowUpRight size={18}/></a> : <div className="company-title">{r.title}</div>}<p className="analysis-companies">{(r.companies ?? []).join(' × ')}</p><div className="company-dimensions">{(r.dimensions ?? []).slice(0,3).map(d => <span key={d}>{d}</span>)}{(r.dimensions ?? []).length > 3 && <span>+{(r.dimensions ?? []).length - 3}</span>}</div>{r.insufficient?.length > 0 && <div className="company-conflict"><AlertCircle size={14}/>资料不足：{r.insufficient.join('、')}</div>}{r.error && <div className="company-conflict"><AlertCircle size={14}/>{r.error}</div>}<footer className="document-card-footer"><span>{time(r.updatedAt ?? r.createdAt)}</span><button type="button" className="document-delete" aria-label={'删除友商分析：'+r.title} title="删除友商分析" onClick={()=>setDeletingAnalysis(r)}><Trash2 size={15}/></button><button disabled={!r.taskId} onClick={() => { if(r.taskId) location.hash=r.taskId; }}>AI 会话 ↗</button></footer></article>)}</div> : <div className="industry-empty"><GitCompare size={34}/><h2>{query ? '没有匹配的分析报告' : '从已有公司资料开始对比'}</h2><p>{query ? '试试其他报告标题、公司或维度。' : sourceCompanies.length >= 2 ? '选择至少两家已收录公司，生成只引用全量信息的友商分析报告。' : '全量信息中至少需要两家已收录公司，才能开始友商分析。'}</p>{!query && (sourceCompanies.length >= 2 ? <button className="secondary" onClick={beginAnalysis}><GitCompare size={16}/>新建友商分析</button> : <button className="secondary" onClick={() => { setTab('library'); refreshCompanies(); }}><Library size={16}/>去更新全量信息</button>)}</div> : history.length ? <div className="industry-history">{history.map(t => <article key={t.id} id={'task-card-'+t.id} tabIndex={-1}><span className={'task-status ' + t.status}>{status(t)}</span><div><button onClick={() => open(t)}>{t.direction}</button><p>{time(t.createdAt)} · {t.sources === 'web' ? '全网查询' : t.sources}</p></div>{['failed','interrupted'].includes(t.status) && <button className="secondary" onClick={() => retry(t)}>重试</button>}<button className="secondary" onClick={() => open(t)}>继续会话 <ArrowUpRight size={14}/></button></article>)}{cursor && <button className="secondary" onClick={async () => { try { const page = await api('/tasks?limit=100&cursor=' + cursor); setTasks(v => [...v, ...page.items]); setCursor(page.nextCursor); } catch (e) { setError(e.message); } }}>加载更多</button>}</div> : <div className="industry-empty"><History size={30}/><h2>暂无{filter === 'all' ? '' : '匹配的'}任务记录</h2><p>启动调研后，进度与原生会话会保存在这里。</p></div>}
    <footer className="industry-foot">每一条信息，都有来源。<span>INDUSTRY RESEARCH WORKSPACE</span></footer></div></section>}
    </main>{deletingAnalysis&&<DocumentDeleteModal kind="analysis" target={deletingAnalysis.url??deletingAnalysis.taskId} title={deletingAnalysis.title} scope={config?.documentScope} onClose={()=>setDeletingAnalysis(null)} onRebind={()=>{setDeletingAnalysis(null);setModal('binding-rebind');}} onDeleted={()=>{reportRevision.current++;setReports(items=>items.filter(r=>r.url!==deletingAnalysis.url||!deletingAnalysis.url&&r.taskId!==deletingAnalysis.taskId));setAnalysisTasks(items=>items.filter(t=>t.taskId!==deletingAnalysis.taskId));setDeletingAnalysis(null);}}/>}{deletingCompany&&<DocumentDeleteModal kind="company" target={deletingCompany.url} title={deletingCompany.name} scope={config?.documentScope} onClose={()=>setDeletingCompany(null)} onRebind={()=>{setDeletingCompany(null);setModal('binding-rebind');}} onDeleted={()=>{const url=deletingCompany.url;libraryRevision.current++;hasLibraryResult.current=true;setCompanies(items=>items.filter(c=>c.url!==url));setDeletingCompany(null);}}/>}{modal === 'cli-setup' && <div className="modal-backdrop"><section className="modal" role="dialog" aria-modal="true" aria-label="飞书环境检查"><div className="modal-heading"><h2>飞书环境检查</h2><button aria-label="关闭飞书环境检查" onClick={() => setModal('')}><X size={20}/></button></div><LarkCliSetup onReady={retryFailedReads}/></section></div>}{['binding','binding-bind','binding-replace','binding-rebind','binding-repair'].includes(modal) && <BindingModal onLocateTask={item=>navigateBlockingTask(item)} onOpenTask={item=>navigateBlockingTask(item,true)} onRepaired={notificationTarget ? notificationRepaired : undefined} repair={modal==='binding-repair'} initialAction={modal==='binding-bind' ? 'initial' : modal==='binding-replace' ? 'replace' : modal==='binding-rebind' ? 'rebind' : undefined} onClose={() => { setNotificationTarget(null); setResumeModal(''); setModal(''); }} onStatus={setBinding} onBound={s => { const next = resumeModal; setBinding(s); setResumeModal(''); setModal(next); setConfig(current => current && { ...current, publicationScopePending: true }); void loadConfig(); }}/>} {modal === 'root' && <RootModal current={config?.feishuRoot} onClose={() => setModal('')} onSaved={result => { libraryRevision.current++; reportRevision.current++; setModal(''); if (result.settings) setConfig(current => current ? { ...current, publicationScopePending: true, feishuRoot: result.settings, feishuTarget: result.settings.folderUrl ? '飞书云盘 / 指定文件夹' : `飞书云盘 / ${result.settings.rootName}` } : current); if (result.library) { hasLibraryResult.current = true; setCompanies(result.library.companies ?? []); setSyncedAt(result.library.syncedAt ?? null); } if (result.import?.status === 'failed') { setSyncNotice(''); setSyncError(result.import.message); if (result.import.code === 'FEISHU_DRIVE_SCOPE_REQUIRED') refreshBinding(); } else { setError(''); setSyncError(''); setSyncNotice(result.import?.message ?? '设置已保存'); } load(); }}/>} {['schedule','research'].includes(modal) && <ResearchModal key={modal === 'schedule' ? scheduleKind : 'research'} kind={modal === 'schedule' ? scheduleKind : null} companyCatalog={companyCatalog} onLoadCompanyCatalog={loadCompanyCatalog} onCompanyOptionChange={changeCompanyOption} onClose={() => setModal('')} onCreated={companyTracked}/>} {modal === 'internal-research' && <InternalMaterialModal directoryName={config?.internalDirectoryName} onClose={() => setModal('')} onCreated={t => { setModal(''); open(t); load(); }}/>} {modal === 'analysis' && <AnalysisModal companies={sourceCompanies} onCompanyOptionChange={changeCompanyOption} onClose={() => setModal('')} onCreated={t => { setModal(''); open(t); load(); refreshReports(); }}/>}</div>;
}
function verifiedFeishuUrl(publication) {
  if (publication?.target !== 'feishu' || publication.status !== 'published' || typeof publication.url !== 'string' || !/^https:\/\/[^\s\\]+$/i.test(publication.url)) return null;
  try {
    const url = new URL(publication.url);
    if (url.protocol === 'https:' && url.hostname && !url.username && !url.password) return url.href;
  } catch {}
  return null;
}

function LegacyReport({ task, onSaved }) {
  const { report, legacyFeishuSave } = task;
  const title = report.title || '历史调研报告';
  const url = verifiedFeishuUrl(task.publication);
  const canSave = legacyFeishuSave.available === true && !url;
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const inFlight = useRef(false);

  async function save() {
    if (!canSave || inFlight.current) return;
    inFlight.current = true;
    setBusy(true); setError('');
    try {
      const saved = await api(`/tasks/${task.id}/publish`, { method: 'POST', body: '{}' });
      if (saved?.id !== task.id || !verifiedFeishuUrl(saved.publication)) throw new Error('未收到已验证的飞书文档链接，本地报告已保留。');
      onSaved(saved);
    } catch (e) { setError(e.message); }
    finally { inFlight.current = false; setBusy(false); }
  }

  function download() {
    const objectUrl = URL.createObjectURL(new Blob([report.markdown], { type: 'text/markdown;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = `历史报告-${task.id}.md`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  }

  return <section className="settings-card" aria-labelledby="legacy-report-title">
    <header className="settings-card-heading" style={{ flexWrap: 'wrap' }}>
      <div style={{ minWidth: 0 }}><p className="industry-eyebrow">本地历史报告</p><h2 id="legacy-report-title" style={{ overflowWrap: 'anywhere' }}>{title}</h2></div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <button type="button" className="secondary" onClick={download}><Download size={16} aria-hidden="true"/>下载 Markdown</button>
        {url ? <a className="rw-secondary" style={{ display: 'inline-flex', gap: 6, alignItems: 'center', textDecoration: 'none' }} href={url} target="_blank" rel="noopener noreferrer">在飞书中打开<ArrowUpRight size={16} aria-hidden="true"/></a>
          : (canSave || busy) && <button type="button" className="primary" onClick={save} disabled={busy} aria-busy={busy}>{busy ? <><LoaderCircle size={16} className="spin" aria-hidden="true"/>正在保存…</> : '保存到飞书'}</button>}
      </div>
    </header>
    {report.summary && <p>{report.summary}</p>}
    {url ? <p role="status">已保存到飞书，本地报告仍保留。</p>
      : legacyFeishuSave.reason ? <p role="status">{legacyFeishuSave.reason}</p>
      : canSave ? <p>仅在你点击「保存到飞书」后尝试保存，不会重新调研。</p> : null}
    {error && <div className="industry-error" role="alert">{error}</div>}
    {/* Keep Markdown, including any embedded HTML, as text. */}
    <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 14, lineHeight: 1.8, margin: '20px 0 0', padding: '18px 20px', border: '1px solid #dce7de', borderRadius: 8, background: '#f7f9f6' }}>{report.markdown}</pre>
  </section>;
}

const preferenceOption = (field, name, method) => api('/industry/preference-options/' + field, { method, body: JSON.stringify({ name }) });
function useOptionMutation(lock, setError) {
  const [saving, setSaving] = useState(false);
  async function mutate(update) {
    if (lock.current) return false;
    lock.current = true; setSaving(true); setError('');
    try { await update(); return true; }
    catch (e) { setError(e.message); return false; }
    finally { lock.current = false; setSaving(false); }
  }
  return [saving, mutate];
}

function AnalysisModal({ companies, onCompanyOptionChange, onClose, onCreated }) {
 const [companyOptions, setCompanyOptions] = useState([]), [prefs, setPrefs] = useState(null), [selection, setSelectedCompanies] = useState([]), [dimensions, setDimensions] = useState([]), [prompt, setPrompt] = useState(null), [error, setError] = useState(''), [busy, setBusy] = useState(false);
 const [requirements, setRequirements] = useState('');
 const key = useRef(crypto.randomUUID()), lock = useRef(false), dialog = useRef(null);
 const [saving, mutate] = useOptionMutation(lock, setError);
 useEffect(() => {
   let live = true;
   Promise.all([api('/industry/preference-options'), api('/industry/company-options?includeDocuments=true')]).then(([v, catalog]) => {
     if (live) { setPrefs(v); setDimensions(v.dimensions); setCompanyOptions(catalog.companies); }
   }).catch(e => { if (live) setError(e.message); });
   const previous = document.activeElement;
   dialog.current?.querySelector('button')?.focus();
   const listener = e => { if (e.key === 'Escape' && !lock.current) onClose(); if (e.key === 'Tab') { const els = [...dialog.current.querySelectorAll('button:not(:disabled),input:not(:disabled),textarea:not(:disabled)')], first = els[0], last = els.at(-1); if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); } else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); } } };
   document.addEventListener('keydown', listener);
   return () => { live = false; document.removeEventListener('keydown', listener); previous?.focus(); };
 }, []);
 const documented = new Set(companies.map(c => c.name));
 const unavailable = new Set(companyOptions.filter(name => !documented.has(name)));
 const selectedCompanies = selection.filter(name => documented.has(name) && companyOptions.includes(name));
 const extra = requirements.trim();
 const generated = analysisDefaultPrompt(selectedCompanies, dimensions, extra);
 const change = setter => value => { setter(value); setPrompt(null); };
 const removeCompany = name => mutate(async () => {
   setCompanyOptions(await onCompanyOptionChange(name, 'DELETE', true));
   setSelectedCompanies(old => old.filter(value => value !== name));
   if (selectedCompanies.includes(name)) setPrompt(null);
 });
 const changeDimension = (name, method) => mutate(async () => {
   const saved = await preferenceOption('dimensions', name, method);
   setPrefs(saved);
   if (method === 'POST') change(setDimensions)(old => [...new Set([...old, name])]);
   else if (dimensions.includes(name)) change(setDimensions)(old => old.filter(value => value !== name));
 });
 const editingDisabled = busy || saving;
 const canSubmit = !editingDisabled && prefs && selectedCompanies.length >= 2 && selectedCompanies.length <= 60 && dimensions.length > 0 && dimensions.length <= 60;
 async function submit(e) {
   e.preventDefault(); if (lock.current || !canSubmit) return;
   lock.current = true; setBusy(true); setError('');
   try {
     const task = await api('/analysis/tasks', { method: 'POST', headers: { 'Idempotency-Key': key.current }, body: JSON.stringify({ companies: selectedCompanies, dimensions, prompt: prompt ?? generated, ...(extra ? { requirements: extra } : {}) }) });
     onCreated(task);
   } catch (e) { setError(e.message); } finally { lock.current = false; setBusy(false); }
 }
 return <div className="industry-modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget && !lock.current) onClose(); }}>
   <section ref={dialog} className="industry-modal" role="dialog" aria-modal="true" aria-labelledby="analysis-modal-title">
     <header><span><GitCompare size={18}/> 友商对比</span><button disabled={editingDisabled} aria-label="关闭友商分析配置" onClick={onClose}><X size={20}/></button></header>
     <h2 id="analysis-modal-title">新建友商分析</h2><p>只从全量信息已有公司文档中提取资料。未收录的公司不可选；资料不足时会明确标注，不使用库外信息补全。</p>
     <form onSubmit={submit}><fieldset disabled={editingDisabled || !prefs} className="industry-form-fields">
       <ChoiceGroup title="调研公司" values={companyOptions} unavailable={unavailable} selected={selectedCompanies} onChange={change(setSelectedCompanies)} onRemove={removeCompany}/>
       {prefs && <ChoiceGroup title="对比维度" values={prefs.dimensions} selected={dimensions} onChange={change(setDimensions)} onAdd={v => changeDimension(v, 'POST')} onRemove={v => changeDimension(v, 'DELETE')}/>}
       <label className="industry-field">其他要求 <small>选填</small><textarea maxLength={2000} placeholder="如：使用框图对比公司营收增长趋势" value={requirements} onChange={e => change(setRequirements)(e.target.value)}/></label>
       <label className="industry-field">任务 Prompt <small>可直接编辑</small><textarea className="industry-prompt" required minLength={10} maxLength={14000} value={prompt ?? generated} onChange={e => setPrompt(e.target.value)}/></label>
     </fieldset>{error && <p role="alert" className="industry-error">{error}</p>}
     <footer><span>{selectedCompanies.length} 家公司 · {dimensions.length} 个对比维度</span><button className="primary" disabled={!canSubmit}>{busy ? <LoaderCircle className="spin" size={16}/> : <GitCompare size={16}/>}启动</button></footer></form>
   </section>
 </div>;
}
function ResearchModal({ onClose, onCreated, kind, companyCatalog, onLoadCompanyCatalog, onCompanyOptionChange }) {
  const scheduled = Boolean(kind);
  const [prefs, setPrefs] = useState(null), [initialResearch,setInitialResearch] = useState(null);
  const [companies,setCompanies] = useState([]);
  const [dimensions,setDimensions] = useState([]), [sources,setSources] = useState([]);
  const [requirements,setRequirements] = useState(''), [prompt,setPrompt] = useState(null), [error,setError] = useState(''), [busy,setBusy] = useState(false);
  const [savedPlan,setSavedPlan] = useState(null), [timingChanged,setTimingChanged] = useState(false);
  const [ownershipPreview, setOwnershipPreview] = useState(null), [ownershipAcknowledged, setOwnershipAcknowledged] = useState(false);
  const [ownershipAction, setOwnershipAction] = useState(''), [ownershipError, setOwnershipError] = useState(''), [ownershipConfirmed, setOwnershipConfirmed] = useState(false);
  const ownershipRequired = scheduled && savedPlan?.ownershipConfirmationRequired === true;
  const [time,setTime]=useState('10:00'), [weekday,setWeekday]=useState(5), [available,setAvailable]=useState(true);
  const key = useRef(crypto.randomUUID()), lock = useRef(false), dialog = useRef(null), ownershipFocus = useRef(null);
  const [saving, mutate] = useOptionMutation(lock, setError);
  useEffect(() => {
    if (!ownershipAction && (ownershipPreview || ownershipError || ownershipConfirmed)) ownershipFocus.current?.focus();
  }, [ownershipAction, ownershipPreview, ownershipError, ownershipConfirmed]);
  useEffect(() => {
    let live = true;
    const schedule = scheduled ? api('/briefings/schedule?kind='+kind) : null;
    Promise.all([api('/industry/preference-options'), schedule, onLoadCompanyCatalog({ reportError: false })]).then(([v,plan]) => {
      if (!live) return;
      // A never-configured plan has synthetic research with no companies.
      const research = plan?.research?.companies?.length ? plan.research : null;
      setInitialResearch(research);
      setPrefs(v);
      setDimensions(research?.dimensions ?? v.dimensions);
      setSources(research?.sources ?? (v.sources.includes(DEFAULT_RESEARCH_SOURCE) ? [DEFAULT_RESEARCH_SOURCE] : []));
      if (plan) {
        setAvailable(plan.available);
        setSavedPlan(plan);
        if (research) {
          setCompanies(research.companies);
          setRequirements(research.requirements);
          setPrompt(research.prompt ?? null);
          setTime(plan.time); setWeekday(plan.weekday);
        }
      }
    }).catch(e => { if (live) setError(e.message); });
    const previous = document.activeElement;
    dialog.current?.querySelector('button')?.focus();
    const listener = e => {
      if (e.key === 'Escape' && !lock.current) onClose();
      if (e.key !== 'Tab') return;
      const els = [...dialog.current.querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),a[href]')];
      const first = els[0], last = els.at(-1);
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', listener);
    return () => { live=false; document.removeEventListener('keydown',listener); previous?.focus(); };
  }, []);
  const promptCompanies = companies.length ? companies : ['调研公司'];
  const generated = scheduled ? briefingPrompt({kind,companies:promptCompanies,dimensions,sources,requirements},{display:'{{时间范围}}'}) : withReportFormat(`帮我对【${promptCompanies.join('、')}】在【${sources.join('、')}】进行【${dimensions.join('、')}】的调研${requirements ? `，并满足【${requirements}】` : ''}，自动去重合并保存到飞书云盘【全量信息】中。并呈现本次更新摘要。`);
  const change = setter => value => { setter(value); setPrompt(null); };
  const changeTiming = setter => value => { setter(value); setTimingChanged(true); };
  const changeCompany = (name, method) => mutate(async () => {
    await onCompanyOptionChange(name, method);
    if (method === 'POST') change(setCompanies)(old => [...new Set([...old, name])]);
    else if (!initialResearch?.companies.includes(name) && companies.includes(name)) change(setCompanies)(old => old.filter(value => value !== name));
  });
  async function stopSchedule() {
    if (lock.current || !savedPlan?.enabled) return;
    lock.current = true; setBusy(true); setError('');
    try { await api('/briefings/schedule?kind='+kind,{method:'DELETE'}); onClose(); }
    catch(e) { setError(e.message); }
    finally { lock.current=false; setBusy(false); }
  }
  const changePreference = (field, name, method) => mutate(async () => {
    setPrefs(await preferenceOption(field, name, method));
    const setter = field === 'dimensions' ? setDimensions : setSources;
    const selected = field === 'dimensions' ? dimensions : sources;
    const value = field === 'sources' ? materialSourceNames([name])[0] : name;
    if (method === 'POST') change(setter)(old => [...new Set([...old, value])]);
    else if (!initialResearch?.[field].includes(value) && selected.includes(value)) change(setter)(old => old.filter(item => item !== value));
  });
  async function previewOwnership() {
    if (lock.current || !ownershipRequired) return;
    lock.current = true;
    setOwnershipAction('preview'); setOwnershipError('');
    setOwnershipPreview(null); setOwnershipAcknowledged(false);
    try {
      const preview = await api(`/briefings/schedule/ownership?kind=${kind}`, { cache: 'no-store' });
      if (preview?.kind !== kind || !preview.confirmation || !preview.appId || !preview.ownerOpenId || !preview.rootName) {
        throw new Error('未取得完整的待确认归属信息。');
      }
      setOwnershipPreview(preview);
    } catch (e) {
      setOwnershipError(`无法预览归属：${e.message} 请重新获取。`);
    } finally { lock.current = false; setOwnershipAction(''); }
  }
  async function confirmOwnership() {
    if (lock.current || !ownershipRequired || !ownershipAcknowledged || !ownershipPreview) return;
    lock.current = true;
    setOwnershipAction('confirm'); setOwnershipError('');
    try {
      const plan = await api('/briefings/schedule/ownership', {
        method: 'POST', body: JSON.stringify({ kind, confirmation: ownershipPreview.confirmation, confirmed: true }),
      });
      if (plan?.kind !== kind || plan.ownershipConfirmationRequired === true) throw new Error('未收到已确认的计划。');
      // Do not repopulate the editable draft or touch the report history.
      setSavedPlan(plan);
      setAvailable(plan.available);
      setOwnershipConfirmed(true);
    } catch (e) {
      setOwnershipError(`确认归属未完成：${e.message} 请重新获取预览并核对后再确认。`);
    } finally {
      setOwnershipPreview(null); setOwnershipAcknowledged(false);
      lock.current = false; setOwnershipAction('');
    }
  }
  const editingDisabled = busy || saving || Boolean(ownershipAction);
  const canSubmit = !editingDisabled && prefs && companyCatalog && (!scheduled || (available && !ownershipRequired)) &&
    [companies, dimensions, sources].every(values => values.length > 0 && values.length <= 60);
  async function submit(e) {
    e.preventDefault();
    if (lock.current || !canSubmit) return;
    lock.current=true; setBusy(true); setError('');
    const research = {companies,dimensions,sources,requirements,prompt:prompt??generated};
    try {
      if (scheduled) {
        await api('/briefings/schedule',{method:'PUT',body:JSON.stringify({kind,time,weekday,enabled:true,research})});
        onClose();
      } else {
        onCreated(await api('/industry/tasks',{method:'POST',headers:{'Idempotency-Key':key.current,'X-Start-Briefing-Schedules':'true'},body:JSON.stringify(research)}));
      }
    } catch(e) { setError(e.message); }
    finally { lock.current=false; setBusy(false); }
  }
  return <div className="industry-modal-backdrop" onMouseDown={e=>{if(e.target===e.currentTarget&&!lock.current)onClose();}}>
    <section ref={dialog} className="industry-modal" role="dialog" aria-modal="true" aria-labelledby="research-modal-title">
      <header><span><Sparkles size={18}/> {scheduled ? '定时任务' : '新一轮调研'}</span><button disabled={editingDisabled} aria-label="关闭调研配置" onClick={onClose}><X size={20}/></button></header>
      <h2 id="research-modal-title">{scheduled ? briefingActionLabel(kind) : START_COMPANY_TRACKING}</h2>
      <p>选择研究范围，已有资料将自动去重合并。单次调研超过 30 分钟未完成时标记失败，已完成文档保留。</p>
      {!scheduled && <p>在 DSH 提交本次调研时，尚未设置的公司日报和周报将自动启用（北京时间每天 10:00、每周五 10:00）。已有计划不变。</p>}
      {ownershipRequired && <section aria-labelledby="schedule-ownership-title" aria-busy={Boolean(ownershipAction)} style={{padding:'14px 16px',border:'1px solid #e7d8b4',borderRadius:8,background:'#fffbf2',marginBottom:16}}>
        <h3 id="schedule-ownership-title" style={{margin:'0 0 6px',fontSize:14}}>定时计划待确认归属</h3>
        <p style={{margin:'0 0 10px',lineHeight:1.65}}>此旧计划尚未绑定飞书归属。计划和历史报告会保留，确认前不执行。核对并确认原飞书应用、账号和目录后，只恢复未来的定时追踪，不会自动补跑确认前错过的任务。普通保存不能确认归属。</p>
        {ownershipPreview ? <>
          <dl style={{display:'grid',gridTemplateColumns:'max-content minmax(0, 1fr)',gap:'4px 12px',margin:'0 0 12px',overflowWrap:'anywhere'}}>
            <dt>飞书应用 ID</dt><dd style={{margin:0}}>{ownershipPreview.appId}</dd>
            <dt>飞书账号 Open ID</dt><dd style={{margin:0}}>{ownershipPreview.ownerOpenId}</dd>
            <dt>飞书根目录</dt><dd style={{margin:0}}>{ownershipPreview.rootName}</dd>
            {ownershipPreview.folderUrl ? <><dt>文件夹链接</dt><dd style={{margin:0}}>{/^https?:\/\//i.test(ownershipPreview.folderUrl)
              ? <a style={{color:'#286749',textDecoration:'underline'}} href={ownershipPreview.folderUrl} target="_blank" rel="noreferrer">{ownershipPreview.folderUrl}</a> : ownershipPreview.folderUrl}</dd></>
              : ownershipPreview.folderToken && <><dt>文件夹 ID</dt><dd style={{margin:0}}>{ownershipPreview.folderToken}</dd></>}
          </dl>
          <label style={{display:'flex',alignItems:'center',gap:8,marginBottom:10}}><input ref={ownershipFocus} type="checkbox" checked={ownershipAcknowledged} disabled={editingDisabled} onChange={e=>setOwnershipAcknowledged(e.target.checked)}/>我已核对以上信息，确认这是此计划原来的飞书归属。</label>
          <button type="button" className="primary" disabled={editingDisabled || !ownershipAcknowledged} onClick={confirmOwnership}>{ownershipAction==='confirm' ? '正在确认…' : '确认归属'}</button>
        </> : <button ref={ownershipFocus} type="button" className="secondary" disabled={editingDisabled} onClick={previewOwnership}>{ownershipAction==='preview' ? '正在读取归属…' : ownershipError ? '重新获取归属预览' : '查看待确认的归属'}</button>}
        {ownershipError && <p className="industry-error" role="alert">{ownershipError}</p>}
      </section>}
      {ownershipConfirmed && <p ref={ownershipFocus} tabIndex={-1} role="status">已确认归属。历史报告保留，确认前错过的任务不会补跑；如修改了设置，仍需另行保存。</p>}
      <form onSubmit={submit}><fieldset disabled={editingDisabled || !prefs || !companyCatalog} className="industry-form-fields">
        {scheduled&&<>
          <label className="industry-field">发送时间（北京时间）<input type="time" required value={time} onChange={e=>changeTiming(setTime)(e.target.value)}/></label>
          {kind==='weekly'&&<label className="industry-field">每周<select value={weekday} onChange={e=>changeTiming(setWeekday)(Number(e.target.value))}>{['一','二','三','四','五','六','日'].map((v,i)=><option key={v} value={i+1}>周{v}</option>)}</select></label>}
          <p>{!ownershipRequired && '保存后按设置的时间自动追踪。'}Prompt 中的 {'{{时间范围}}'} 会在每次执行时替换为当期范围。</p>
          {savedPlan?.enabled&&<div><button type="button" className="secondary" onClick={stopSchedule}>{kind==='daily' ? '关闭每日追踪' : '关闭每周追踪'}</button></div>}
          {!ownershipRequired&&!timingChanged&&savedPlan?.nextRunAt&&<p role="status">下次执行：{new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'long',day:'numeric',weekday:'short',hour:'2-digit',minute:'2-digit'}).format(new Date(savedPlan.nextRunAt))}（北京时间）</p>}
          {!ownershipRequired&&!timingChanged&&savedPlan?.todayTimePassed&&<p role="status">今天的发送时间已过。{!ownershipConfirmed&&!savedPlan.ownershipConfirmedAt&&'若服务在发送时间正常运行，本日不会补跑；若 DSH 在发送时间关闭，重启后会自动补发。'}</p>}
          {!available&&<p role="alert">当前宿主未启用官方 Schedule 服务。</p>}
        </>}
        <ChoiceGroup title="调研公司" values={companyCatalog ?? []} legacy={initialResearch?.companies} selected={companies} onChange={change(setCompanies)} onAdd={v=>changeCompany(v,'POST')} onRemove={v=>changeCompany(v,'DELETE')}/>
        {prefs&&<>
          <ChoiceGroup title="调研维度" values={prefs.dimensions} legacy={initialResearch?.dimensions} selected={dimensions} onChange={change(setDimensions)} onAdd={v=>changePreference('dimensions',v,'POST')} onRemove={v=>changePreference('dimensions',v,'DELETE')}/>
          <ChoiceGroup title="数据源" values={prefs.sources} legacy={initialResearch?.sources} selected={sources} onChange={change(setSources)} onAdd={v=>changePreference('sources',v,'POST')} onRemove={v=>changePreference('sources',v,'DELETE')}/>
        </>}
        <label className="industry-field">其他要求<textarea maxLength={2000} placeholder="例如：优先补充最近一年的融资和产品发布信息，注明原始出处" value={requirements} onChange={e=>change(setRequirements)(e.target.value)}/></label>
        <label className="industry-field">任务 Prompt <small>可直接编辑</small><textarea className="industry-prompt" required minLength={10} maxLength={14000} value={prompt??generated} onChange={e=>setPrompt(e.target.value)}/></label>
      </fieldset>{error&&<p role="alert" className="industry-error">{error}</p>}
      <footer><span>{companies.length} 家公司 · {dimensions.length} 个维度 · {sources.length} 个信源</span>
        <button type="submit" className="primary" disabled={!canSubmit}>{busy?<LoaderCircle className="spin" size={16}/>:<Sparkles size={16}/>} {scheduled?'保存':'启动'}</button>
      </footer></form>
    </section>
  </div>;
}

function InternalMaterialModal({ directoryName: initialDirectoryName, onClose, onCreated }) {
  const directoryName = initialDirectoryName ?? DEFAULT_MATERIAL_DIRECTORY;
  const [sourceType, setSourceType] = useState('local');
  const [source, setSource] = useState('');
  const [picking, setPicking] = useState(false);
  const pickerController = useRef(null);
  const [requirements, setRequirements] = useState('');
  const [prompt, setPrompt] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const key = useRef(crypto.randomUUID());
  const lock = useRef(false);
  const dialog = useRef(null);
  useEffect(() => () => pickerController.current?.abort(), []);
  const generated = internalMaterialPrompt({source: source.trim(), requirements: requirements.trim(), directoryName});

  useEffect(() => {
    const previous = document.activeElement;
    dialog.current?.querySelector('button')?.focus();
    const listener = event => {
      if (event.key === 'Escape' && !lock.current) onClose();
      if (event.key === 'Tab') {
        const elements = [...dialog.current.querySelectorAll('button:not(:disabled),input:not(:disabled),textarea:not(:disabled)')];
        const first = elements[0], last = elements.at(-1);
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first?.focus();
        }
      }
    };
    document.addEventListener('keydown', listener);
    return () => {
      document.removeEventListener('keydown', listener);
      previous?.focus();
    };
  }, []);

  function changeSourceType(value) {
    setSourceType(value);
    pickerController.current?.abort();
    setSource('');
    setPrompt(null);
    setError('');
  }

  async function submit(event) {
    event.preventDefault();
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      const task = await api('/internal-materials', {
        method: 'POST',
        headers: { 'Idempotency-Key': key.current },
        body: JSON.stringify({ directoryName, sourceType, source: source.trim(), requirements, prompt: prompt ?? generated }),
      });
      onCreated(task);
    } catch (cause) {
      setError(cause.message);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  return <div className="industry-modal-backdrop" onMouseDown={event => {
    if (event.target === event.currentTarget && !busy) onClose();
  }}><section ref={dialog} className="industry-modal" role="dialog" aria-modal="true" aria-labelledby="internal-material-title">
    <header><span><FileText size={18}/> 其他资料解析</span><button disabled={busy} aria-label="关闭其他资料解析" onClick={onClose}><X size={20}/></button></header>
    <h2 id="internal-material-title">其他资料</h2>
    <p>支持录音、视频和内部文档。选择本地文件或填写网络链接，由本次 DSH 会话解析。</p>
    <form onSubmit={submit}><fieldset disabled={busy} className="industry-form-fields">
      <fieldset className="industry-choices"><legend>资料来源</legend><div>
        <label><input type="radio" name="source-type" checked={sourceType === 'local'} onChange={() => changeSourceType('local')}/>本地文件路径</label>
        <label><input type="radio" name="source-type" checked={sourceType === 'url'} onChange={() => changeSourceType('url')}/>网络链接</label>
      </div></fieldset>
      {sourceType === 'local' ? <div className="industry-field">
        <label htmlFor="internal-source-path">本地文件完整路径</label>
        <output id="internal-source-path" style={{overflowWrap:'anywhere',whiteSpace:'pre-wrap',display:'block'}}>{source || '点击选择文件获取完整路径'}</output>
        <button type="button" className="secondary" disabled={picking || busy} onClick={async () => {
          if (picking) return; setPicking(true); setError(''); pickerController.current = new AbortController();
          try { const file = await pickHostFile({signal:pickerController.current.signal}); if (file) {setSource(file.path);setPrompt(null);} }
          catch (cause) { if (!pickerController.current.signal.aborted) setError(cause.message); }
          finally {setPicking(false);}
        }}>{picking ? '正在选择…' : '选择本地文件'}</button>
        <small>单个文件不超过 100 MB，使用原始路径，不复制本地文件。</small>
      </div> : <label className="industry-field">网络资料链接
        <input required maxLength={4000} type="url" placeholder="https://…" value={source} onChange={event => { setSource(event.target.value); setPrompt(null); }}/>
      </label>}
      <label className="industry-field">其他要求
        <textarea maxLength={2000} placeholder="例如：重点核对产品发布时间、融资金额和说话人身份" value={requirements} onChange={event => { setRequirements(event.target.value); setPrompt(null); }}/>
      </label>
      <label className="industry-field">任务 Prompt <small>可直接编辑</small>
        <textarea className="industry-prompt" required minLength={10} maxLength={14000} value={prompt ?? generated} onChange={event => setPrompt(event.target.value)}/>
      </label>
      <p className="ai-config-hint">保存原始资料、逐字稿和会议纪要；提及调研公司时自动去重更新全量信息。</p>
      {error && <p className="industry-error" role="alert">{error}</p>}
    </fieldset><footer><span>{sourceType === 'local' ? '本地文件' : '网络资料'} · 结果仅存飞书</span><button className="primary" disabled={busy || picking || !source.trim()}>{busy ? <LoaderCircle className="spin" size={16}/> : <FileText size={16}/>}启动</button></footer></form>
  </section></div>;
}
