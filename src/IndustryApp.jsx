import { taskArea } from '../server/repair-routing.mjs';
import { RepairButton, RepairActions, retryLabel } from './RepairButton.jsx';
import { byLaunchTime } from './card-order.mjs';
import { ReportDelivery, ReportRetry } from './ReportDelivery.jsx';
import { StorageOverview } from './StorageOverview.jsx';
import { StorageLocation } from './StorageLocation.jsx';
import { SharedCompanyCards } from './SharedCompanyCards.jsx';
import { DocumentDeleteModal } from './DocumentDeleteModal.jsx';
import { ChoiceGroup } from './ChoiceGroup.jsx';
import { Topics, useTopicCount } from './Topics.jsx';
import { Settings } from './Settings.jsx';
import { RegistryUpdateNotice } from './RegistryUpdateNotice.jsx';
import { WorkbenchModelPicker } from './WorkbenchModelPicker.jsx';
import { WeChatBindingButton } from './WeChatBinding.jsx';
import { LarkCliSetup } from './LarkCliSetup.jsx';
import { pickHostFile } from './host-file-picker.mjs';
import { internalMaterialPrompt } from '../server/internal-material-prompt.mjs';
import { DEFAULT_MATERIAL_DIRECTORY, materialSourceNames } from '../server/material-directory-names.mjs';
import { BriefingReportCards, Briefings, briefingActionLabel } from './Briefings.jsx';
import { DEFAULT_FEISHU_ROOT_NAME, RESEARCH_TIMEOUT_MINUTES } from '../server/product.mjs';
import { InternalMaterials, reloadMaterials, useMaterialCount } from './InternalMaterials.jsx';
import { briefingPrompt } from './briefing-prompt.mjs';
import React, { useEffect, useRef, useState } from 'react';
import { MessagesSquare, Library, Plus, Search, ArrowUpRight, RefreshCw, X, Sparkles, LoaderCircle, Folder, Building2, Check, AlertCircle, FileText, GitCompare, Settings as SettingsIcon, Trash2, History, Send } from 'lucide-react';
import { DEFAULT_RESEARCH_SOURCE, industryPrompt } from '../server/industry-defaults.mjs';
import { analysisDefaultPrompt, cleanAnalysisTitle } from '../server/analysis-defaults.mjs';
import { hostOrigin } from './host-origin.mjs';
import workbenchLogo from './assets/workbench-logo.png';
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
function companyCards(companies, active, stopped) {
  const saved = new Map(companies.map(company => [company.name, company]));
  const cards = active.map(task => {
    const company = saved.get(task.name);
    saved.delete(task.name);
    return { ...company, ...task, updatedAt: task.createdAt, inProgress: true };
  });
  const busy = new Set(active.map(c => c.name));
  for (const task of stopped) {
    const company = saved.get(task.name);
    if (busy.has(task.name) || Date.parse(company?.updatedAt) > Date.parse(task.updatedAt)) continue;
    saved.delete(task.name);
    cards.push({...company,...task, retryable:true});
  }
  return byLaunchTime([...cards, ...saved.values()]);
}

function CompanyCard({ company: c, index, onDelete, onRetry, retrying }) {
  return <article className="industry-company" data-active={c.inProgress || undefined}>
    <div className="company-top">
      <span className={'company-monogram color-' + index % 4}><Building2 size={18} aria-hidden="true"/></span>
      <span className={c.retryable ? 'task-status '+c.status : 'company-state'}>{c.inProgress || c.retryable ? status(c) : '已收录'}</span>
    </div>
    {c.url ? <a className="company-title" href={c.url} target="_blank" rel="noreferrer">{c.name}<ArrowUpRight size={18}/></a>
      : <div className="company-title">{c.name}</div>}
    <p>{c.dimensions.length} 个研究维度 · {c.retryable ? (c.url ? '可查看上次档案' : '尚未收录') : c.inProgress ? (c.url ? '可查看上次档案' : '保存后可查看档案') : '本次新增 ' + c.added + ' 条'}</p>
    <div className="company-dimensions">{c.dimensions.slice(0,3).map(d => <span key={d}>{d}</span>)}{c.dimensions.length > 3 && <span>+{c.dimensions.length - 3}</span>}</div>
    {c.retryable && <RepairButton area="company" task={c} hasRetry message={c.error || '公司档案调研失败'}/>}
    <ReportRetry task={c}/>
    {!c.inProgress && <ReportDelivery url={c.url}/>}
    <footer className="document-card-footer">
      <span>{time(c.updatedAt)}</span>
      {!c.inProgress && c.url && <button type="button" className="document-delete" aria-label={'删除公司资料：'+c.name} title="删除公司资料" onClick={()=>onDelete(c)}><Trash2 size={15}/></button>}
      {c.retryable && <button type="button" disabled={retrying} onClick={()=>onRetry({id:c.taskId})}>{retrying ? '提交中…' : retryLabel(c, c.batchSize > 1 ? '重试整批' : '重试')}</button>}
      <button disabled={!c.taskId} onClick={() => { if(c.taskId) location.hash=c.taskId; }}>AI 会话 ↗</button>
    </footer>
  </article>;
}

const START_COMPANY_TRACKING = '启动公司追踪';
const briefingViews = { daily: '历史日报', weekly: '历史周报' };
const isBriefingView = view => Object.hasOwn(briefingViews, view);
const companyViews = [
  ['library', '公司档案', Library],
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
export function IndustryApp({ initialConfig, initialBinding, initialTab, restoredView, onTabChange, initialIntent, restricted, sharedCards, cacheSession, requireFeishu:guard, startupError, notice, onCheck, BindingModal, RootModal, Conversation }) {
  const [config, setConfig] = useState(initialConfig), [binding, setBinding] = useState(initialBinding), [tab, selectTab] = useState(() => ['history-daily','history-weekly'].includes(initialIntent) ? initialIntent.slice(8) : initialTab ?? initialView());
  const wechatButton = useRef(null);
  const modelButton = useRef(null);
  const [wechatBound, setWechatBound] = useState(false);
  const [wechatDelivery,setWechatDelivery] = useState(null);
  const [modelState, setModelState] = useState(null);
  const setup = {
    bound: binding?.bound,
    bind: () => restricted ? requireFeishu('bind') : setModal('binding-bind'),
    wechat: wechatBound,
    openWechat: () => wechatButton.current?.click(),
    model: modelState,
    openModel: () => modelButton.current?.click(),
  };
  const [manualSuspended, setManualSuspended] = useState(false);
  const dataPaused = restricted || manualSuspended;
  function manualStatus(next) {
    setBinding(next);
    if (config.cloudOnly && (!next.bound || ['appId','openId'].some(key => next[key] !== initialBinding?.[key]))) {
      // Keep the management dialog alive, not the old account's data or polls.
      setManualSuspended(true);
    }
  }
  function endManagement() {
    setNotificationTarget(null); setModal('');
    if (config.cloudOnly) void onCheck({ previousView:manualSuspended ? null : { tab, query, filter } });
    else { void refreshBinding(); void load(); }
  }
  const [feedbackRequest, setFeedbackRequest] = useState(0);
  const setTab = next => {
    if (next !== 'settings') setFeedbackRequest(0);
    selectTab(next);
    onTabChange(next);
  };
  const [entry, setEntry] = useState(initialIntent);
  // Children consume their initial action only on this mount, not on a later tab visit.
  useEffect(() => { setEntry(null); }, []);
  const requireFeishu = (intent, proceed) => guard(intent, proceed, { config, binding });
  const scopedConfig = { ...config, cacheSession };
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
  const [retryableCompanies, setRetryableCompanies] = useState([]);
  const [activeCompanies, setActiveCompanies] = useState([]);
  const activeRef = useRef([]);
  const [companies, setCompanies] = useState([]), [tasks, setTasks] = useState([]), [cursor, setCursor] = useState(null), [query, setQuery] = useState(restoredView?.query ?? '');
  const [reports, setReports] = useState([]), [analysisTasks, setAnalysisTasks] = useState([]), [reportsSyncedAt, setReportsSyncedAt] = useState(null);
  const [loading, setLoading] = useState(!restricted), [error, setError] = useState(''), [modal, setModal] = useState(() => ['research','internal-research','root'].includes(initialIntent) ? initialIntent : ['daily','weekly'].includes(initialIntent) ? 'schedule' : ''), [selected, setSelected] = useState(null);
  const resumeAnalysis = useRef(initialIntent === 'analysis');
  const [catalogChecked, setCatalogChecked] = useState(false);
  const [scheduleKind, setScheduleKind] = useState(() => ['daily','weekly'].includes(initialIntent) ? initialIntent : null);
  const [notificationTarget, setNotificationTarget] = useState(null), [notificationRevision, setNotificationRevision] = useState(0);
  const [cardTarget,setCardTarget]=useState(null),[deletingCompany,setDeletingCompany]=useState(null),[deletingAnalysis,setDeletingAnalysis]=useState(null);
  async function navigateBlockingTask(item,conversation=false) {
    setModal('');setNotificationTarget(null);setError('');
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
  async function notificationRepaired(identity) {
    if (!notificationTarget) return;
    if (config.cloudOnly && ['appId','openId'].some(key => identity?.[key] !== initialBinding?.[key])) { endManagement(); return; }
    const base = notificationTarget.topic ? 'topics' : notificationTarget.internal ? 'internal-materials' : 'briefings';
    try { const value = await api('/' + base + '/' + notificationTarget.id + '/notify', {method:'POST',body:'{}'}); if (value.notification?.status !== 'sent') setError(value.notification?.error || '权限确认后通知仍未发送，请重试'); } catch(e) { setError(e.message); }
    setNotificationRevision(v=>v+1); setNotificationTarget(null); setModal('');
    if (manualSuspended) void onCheck();
  }
  const [filter, setFilter] = useState(restoredView?.filter ?? 'all');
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
  const cardRevision = useRef();
  async function loadTasks(refreshCards = false) {
    if (taskLock.current) return null;
    taskLock.current = true;
    try {
      const t = await api('/tasks?limit=100');
      const next = t.activeCompanies ?? [];
      const finished = activeRef.current.some(c => !next.some(n => n.taskId === c.taskId));
      if (refreshCards) {
        const before = new Map(tasksRef.current.map(task => [task.id, task]));
        const ended = t.items.some(item => ['ready', 'failed', 'interrupted'].includes(item.status)
          && ['running', 'queued'].includes(before.get(item.id)?.status));
        if (finished || ended || (t.cardRevision && t.cardRevision !== cardRevision.current)) await loadIndex();
        else if (t.items.some(item => {
          const old = before.get(item.id);
          return item.analysis && (!old || old.status !== item.status || old.stage !== item.stage || old.updatedAt !== item.updatedAt);
        })) await loadAnalysisCards();
      }
      cardRevision.current = t.cardRevision;
      activeRef.current = next;
      setActiveCompanies(next);
      setRetryableCompanies(t.retryableCompanies ?? []);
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
  async function load({ refreshConfig = true } = {}) {
    if (dataPaused) return;
    try { await Promise.all([refreshConfig && loadConfig(), loadIndex(), loadTasks(), loadCompanyCatalog()]); } finally { setLoading(false); }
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
  useEffect(() => { if (dataPaused) return; load({ refreshConfig: !initialConfig }); void refreshCompanies().finally(() => setCatalogChecked(true)); refreshReports(); if (!initialBinding) refreshBinding(); }, [dataPaused]);
  const tasksRef = useRef(tasks); tasksRef.current = tasks;
  useEffect(() => {
    if (dataPaused) return;
    let live = true, timer = null;
    const tick = async () => {
      if (!live) return;
      const items = document.hidden ? null : await loadTasks(true);
      const active = activeRef.current.length > 0 || (items ?? tasksRef.current).some(t => ['running', 'queued'].includes(t.status));
      if (live) timer = setTimeout(tick, active ? 4000 : 30000);
    };
    timer = setTimeout(tick, 4000);
    const resume = () => { if (!document.hidden && live) loadTasks(true); };
    document.addEventListener('visibilitychange', resume);
    return () => { live = false; clearTimeout(timer); document.removeEventListener('visibilitychange', resume); };
  }, [dataPaused]);
  useEffect(() => { if (dataPaused) return; let live = true; const sync = () => { if (document.hidden) return; const id = taskIdFromHash(); if (taskIdPattern.test(id)) api('/tasks/' + id).then(v => { if (live && taskIdFromHash() === id) setSelected(v.task); }).catch(e => setError(e.message)); else setSelected(null); }; sync(); window.addEventListener('hashchange', sync); const timer = setInterval(sync, 2000); return () => { live = false; clearInterval(timer); window.removeEventListener('hashchange', sync); }; }, [dataPaused]);
  useEffect(() => { const receive = e => { const origin = hostOrigin(document.referrer, new URLSearchParams(location.search).get('hostOrigin')); if (origin && e.origin === origin && e.source === window.parent && e.data?.type === 'industry-research:show-report' && (e.data.taskId === '' || /^[a-f0-9-]{36}$/.test(e.data.taskId ?? ''))) location.hash = e.data.taskId; }; window.addEventListener('message', receive); return () => window.removeEventListener('message', receive); }, []);
  const [linkedTask, setLinkedTask] = useState(taskIdFromHash);
  useEffect(() => {
    if (!restricted) return;
    const sync = () => setLinkedTask(taskIdFromHash());
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, [restricted]);
  const [briefingNotice, setBriefingNotice] = useState('');
  const open = t => { setCardTarget(null); setSelected(t); location.hash = t.id; };
  const companyTracked = ({autoBriefings, ...task}) => {
    const names = status => [['daily','日报'],['weekly','周报']].filter(([key]) => autoBriefings?.[key] === status).map(([,label]) => label).join('、');
    const enabled = names('enabled'), unconfirmed = names('unconfirmed');
    setBriefingNotice([enabled && `已启用公司${enabled}定时追踪。`, unconfirmed && `本次调研已提交，但未确认启用公司${unconfirmed}；可在对应的追踪设置中手动开启。`].filter(Boolean).join(''));
    setModal(''); open(task); load();
  };
  const back = () => { setCardTarget(null); setSelected(null); location.hash = ''; load(); };
  const begin = () => requireFeishu('research', () => setModal('research'));
  const schedule = kind => requireFeishu(kind, () => { setScheduleKind(kind); setModal('schedule'); });
  const beginInternal = () => requireFeishu('internal-research', () => setModal('internal-research'));
  const beginAnalysis = () => requireFeishu('analysis', () => setModal('analysis'));
  const retryLock = useRef(new Set());
  const [retrying,setRetrying] = useState(new Set());
  async function retry(t) {
    if (!t.id || retryLock.current.has(t.id)) return;
    retryLock.current.add(t.id);
    setRetrying(new Set(retryLock.current));
    try {
      const value = await api(`/tasks/${t.id}/retry`, {method:'POST',body:JSON.stringify({stage:'research'})});
      open(value);
      load();
    } catch (e) { setError(e.message); }
    finally {
      retryLock.current.delete(t.id);
      setRetrying(new Set(retryLock.current));
    }
  }
  const countConfig = dataPaused ? null : scopedConfig;
  const topicCount = useTopicCount(countConfig, !selected && tab === 'topic');
  const materialCount = useMaterialCount(countConfig, !selected && tab === 'internal');
  const cards = companyCards(companies, activeCompanies, retryableCompanies);
  const visible = cards.filter(c => c.name.toLowerCase().includes(query.toLowerCase()));
  const sourceCompanies = companies.filter(c => c.url);
  useEffect(() => {
    if (!resumeAnalysis.current || !catalogChecked || loading) return;
    resumeAnalysis.current = false;
    if (tab !== 'analysis' || dataPaused) return;
    if (config.analysisAvailable && sourceCompanies.length >= 2) setModal('analysis');
    else setError(!config.analysisAvailable ? '友商分析需要在 DSH 原生会话中运行并保存到飞书' : '至少需要 2 家已有公司档案报告的公司');
  }, [catalogChecked, loading, tab, dataPaused, config.analysisAvailable, sourceCompanies.length]);
  const analysisCards = byLaunchTime([...analysisTasks, ...reports]);
  const companyCounts = { library: cards.length, analysis: analysisCards.length, internal: materialCount };
  const visibleAnalysis = analysisCards.filter(r => [r.title, ...(r.companies ?? []), ...(r.dimensions ?? [])].join(' ').toLowerCase().includes(query.toLowerCase()));
  const history = tasks.filter(t => !t.briefing && !t.internal && !t.topic && t.direction.includes(query) && (filter === 'all' || t.status === filter));
  const briefingConfig = restricted || config?.publicationScopePending ? null : scopedConfig;
  const companyTab = tab === 'history' || isBriefingView(tab) ? 'library' : tab;
  const companyView = companyViews.find(([key]) => key === companyTab);
  const pageName = selected ? 'AI 会话' : ({ topic: '主题追踪', settings: '设置', history: '历史 AI 任务' })[tab] ?? (isBriefingView(tab) ? briefingViews[tab] : companyView?.[1]);
  function navigate(next) {
    back();
    setTab(next);
    setQuery('');
    if (restricted) return;
    if (next === 'library') enterLibrary();
    if (next === 'analysis') enterAnalysis();
  }
  const pageIntro = tab === 'library' ? '追踪公司最新信息，自动聚合总库，长期沉淀信息库。' : tab === 'analysis' ? '定制比较方式，对比公司差距' : '每一次调研都有迹可循，随时回到原生会话继续探索。';
  const bindingLabel = binding?.bound ? `已绑定飞书：${binding.userName || '当前账号'}${binding.appName ? `，当前应用：${binding.appName}` : ''}` : undefined;
  const primaryLabel = tab === 'analysis' ? '新建友商分析' : START_COMPANY_TRACKING;
  const primaryDisabled = !restricted && tab === 'analysis' && (!config?.analysisAvailable || sourceCompanies.length < 2);
  const repairActions = {
    retry, blocked:modelState?.blocked,
    openModel() {
      if (!modelButton.current) return false;
      modelButton.current.click();
      return true;
    },
  };
  return <RepairActions.Provider value={repairActions}><div className="industry-shell">
    {!manualSuspended && <><aside className="industry-sidebar">
      <a className="industry-brand" href="#" onClick={back}>
        <img src={workbenchLogo} alt="" width={34} height={34}/>
        <svg className="industry-whale" viewBox="0 0 500 500" aria-hidden="true">
          <circle cx="249.5" cy="249.5" r="113"/>
          <path/>
        </svg>
        资讯追踪
      </a>
      <RegistryUpdateNotice/>
      <a className="industry-star-link" href="https://github.com/zaki-zeyi/dsh-follow" target="_blank" rel="noopener noreferrer" aria-label="🌟点个Star支持一下">
        <span aria-hidden="true">🌟</span><span className="industry-star-label">点个Star支持一下</span>
      </a>
      <div className="side-caption" id="industry-nav-label">研究空间</div>
      <nav className="industry-workbench-nav" aria-labelledby="industry-nav-label">
        <ul role="list">
          <li><button type="button" title="主题追踪" aria-label="主题追踪" aria-describedby={topicCount != null ? 'topic-count' : undefined} aria-current={!selected && tab === 'topic' ? 'page' : undefined} onClick={() => navigate('topic')}><Search size={18} aria-hidden="true"/>主题追踪{topicCount != null && <span id="topic-count">{topicCount}</span>}</button></li>
          <li>
            <button type="button" id="industry-company-nav-label" title="公司追踪" aria-current={!selected && companyView ? 'true' : undefined} onClick={() => navigate('library')}><Building2 size={18} aria-hidden="true"/>公司追踪</button>
            <ul role="list" aria-labelledby="industry-company-nav-label" className="industry-company-nav">
              {companyViews.map(([key, label, Icon]) => <li key={key}>
                <button type="button" title={label} aria-label={key === 'internal' ? label : undefined} aria-describedby={key === 'internal' && materialCount != null ? 'internal-count' : undefined} aria-current={!selected && companyTab === key ? 'page' : undefined} onClick={() => navigate(key)}>
                  <Icon size={16} aria-hidden="true"/>{label}
                  {!restricted && companyCounts[key] != null && <span id={key + '-count'}>{companyCounts[key]}</span>}
                </button>
              </li>)}
            </ul>
          </li>
        </ul>
      </nav>
      <div className="industry-side-bottom">
        <p className="industry-side-tagline">你关注的，才是重要的！</p>
        <small>DSH · News Tracking</small>
        <button type="button" className="industry-contact" aria-label="联系我们" title="联系我们" onClick={() => {
          navigate('settings');
          setFeedbackRequest(n => n + 1);
        }}><MessagesSquare size={14} aria-hidden="true"/><span>联系我们</span></button>
      </div>
    </aside>
    <main className="industry-main">
    <header className="industry-top">
      <RepairButton launcher/>
      <div className="industry-top-actions">
        <WorkbenchModelPicker buttonRef={modelButton} onState={setModelState}/>
        {binding?.bound ? <button type="button" className="industry-top-compact"
          aria-label={`管理飞书绑定 · ${bindingLabel}`} title={bindingLabel} aria-haspopup="dialog" onClick={() => setModal('binding')}>
          <Send size={14} aria-hidden="true"/><span className="industry-top-label">已绑定飞书</span>
        </button> : <button onClick={setup.bind}>绑定飞书</button>}
        <WeChatBindingButton buttonRef={wechatButton} onBound={setWechatBound} onDelivery={setWechatDelivery}/>
        <button className="industry-top-compact" title="设置飞书根目录" onClick={() => requireFeishu('root', () => setModal('root'))}>
          <Folder size={14} aria-hidden="true"/><span className="industry-top-label">设置飞书根目录</span>
        </button>
        <button className="industry-settings-button" aria-label="设置" title="设置" onClick={() => { back(); setTab('settings'); }}><SettingsIcon size={17} aria-hidden="true"/><span className="industry-top-label">设置</span></button>
      </div>
    </header>
    {wechatDelivery?.pending>0 && <div className="industry-demo" role="status">
      微信有 {wechatDelivery.pending} 条报告通知待补发。
      {wechatDelivery.waitingReply>0 ? `请在微信私聊中给机器人发一条消息，收到回复后会自动尝试补发其中 ${wechatDelivery.waitingReply} 条。` : '连接可用时会自动重试。'}
    </div>}
    {restricted && <p className="industry-preview-note">无需绑定即可浏览共享公司档案。启动追踪、上传资料到飞书时需扫码绑定。</p>}
    {notice && <div className="industry-demo" role="status">{notice}</div>}
    {config.feishuRootError && <div className="industry-demo" role="alert">读取飞书根目录失败。{config.feishuRootError} <button className="secondary" onClick={() => onCheck({ previousView: { tab, query, filter } })}>重新读取目录</button><RepairButton area="storage"/></div>}
    {binding?.verifyDeferred && <div className="industry-demo" role="status">{binding.notice}</div>}
    {startupError && <div className="industry-error" role="alert">{startupError}<button onClick={onCheck}>重新检查绑定</button><RepairButton area="feishu"/></div>}
    {restricted && taskIdPattern.test(linkedTask) && <div className="industry-demo">此链接指向工作台中的 AI 会话。<button onClick={() => requireFeishu('task-link')}>查看 AI 会话</button></div>}
    {briefingNotice && <div className="industry-demo" role="status">{briefingNotice} <button className="industry-icon" aria-label="关闭定时追踪提示" onClick={() => setBriefingNotice('')}><X size={16}/></button></div>}
    {binding?.operation?.status==='failed' && <div className="industry-error" role="alert">所选应用已保留，但个人授权尚未完成。{binding.operation.error}<RepairButton area="feishu"/></div>}
    {(syncError || reportSyncError || error) && <div className="industry-error" role="alert"><AlertCircle size={17}/>{syncError || reportSyncError || error}<button onClick={() => setModal('cli-setup')}>检查飞书环境</button><button aria-label="关闭错误" onClick={() => { setError(''); setSyncError(''); setReportSyncError(''); }}><X size={16}/></button>{(syncError || reportSyncError) && <RepairButton area="storage"/>}</div>}
    {syncNotice && <div className="industry-success" role="status"><Check size={17}/>{syncNotice}<button aria-label="关闭提示" onClick={() => setSyncNotice('')}><X size={16}/></button></div>}
    {selected ? <section className="industry-content"><button className="secondary" onClick={back}>← 返回工作台</button><div className="industry-heading"><div><p className="industry-eyebrow">RESEARCH SESSION</p><h1>{selected.direction}</h1><p>{status(selected)} · {time(selected.createdAt)}</p></div>{['failed', 'interrupted'].includes(selected.status) && <button className="primary" onClick={() => retry(selected)}>{retryLabel(selected,'重试任务')}</button>}</div>{selected.autoDaily?.status==='pending'&&<p role="status">正在后台设置每日 {selected.autoDaily.time} 的主题日报…</p>}{selected.autoDaily?.status==='enabled'&&<p className="card-meta">主题日报已启用 · 每天 {selected.autoDaily.time}（北京时间）</p>}{selected.autoDaily?.status==='unconfirmed'&&<p className="industry-error" role="alert">调研已提交，未能确认启用主题日报。请返回工作台，在「设置日报」中核对。</p>}{selected.error && <div role="alert" className="industry-error">{selected.error}<RepairButton task={selected} area={taskArea(selected)} hasRetry/></div>}{selected.nativeSession ? <Conversation task={selected}/> : <div className="industry-empty"><Sparkles/><h2>{config?.mode === 'demo' ? '离线流程演示' : '请从 DSH 打开原生会话'}</h2><p>当前任务状态：{status(selected)}。演示不会检索真实资料或上传飞书。</p></div>}</section> : tab === 'topic' ? <Topics setup={setup} onLocationChange={loadConfig} restricted={restricted} requireFeishu={requireFeishu} initialIntent={entry} config={scopedConfig} onRebind={()=>setModal('binding-rebind')} onOpen={open} onRetry={retry} onFixNotification={repairNotification}/> : tab === 'settings' ? <Settings key={feedbackRequest} focusFeedback={feedbackRequest > 0} restricted={restricted} requireFeishu={requireFeishu} initialIntent={entry}/> : isBriefingView(tab) ? <Briefings restricted={restricted} onRead={() => requireFeishu('read')} key={tab} focusRequest={cardTarget} kind={tab} config={briefingConfig} onBack={() => navigate('library')} onOpen={open} onRetry={retry} onFixNotification={repairNotification} onRebind={()=>setModal('binding-rebind')} notificationRevision={notificationRevision}/> : tab === 'internal' ? <InternalMaterials restricted={restricted} requireFeishu={requireFeishu} onRebind={()=>setModal('binding-rebind')} focusRequest={cardTarget} config={scopedConfig} onCreate={beginInternal} onOpen={open} onRetry={retry} retrying={retrying} onFixNotification={repairNotification} notificationRevision={notificationRevision}/> : <section className="industry-content"><p className="industry-eyebrow">INDUSTRY INTELLIGENCE / {tab === 'analysis' ? '02' : '01'}</p><div className="industry-heading"><div><h1>{pageName}</h1><p>{pageIntro}</p></div><button className="primary" disabled={primaryDisabled} title={primaryDisabled && tab === 'analysis' ? '至少需要 2 家已有公司档案报告的公司' : undefined} onClick={tab === 'analysis' ? beginAnalysis : begin}>{tab === 'analysis' ? <GitCompare size={17}/> : <Plus size={17}/>} {primaryLabel}</button></div>
    {tab === 'library' && <BriefingReportCards onOpen={open} restricted={restricted} config={briefingConfig} onHistory={kind => restricted ? requireFeishu('history-' + kind, () => navigate(kind)) : navigate(kind)} onSchedule={schedule} onRetry={retry}/>}
    {['library','history'].includes(tab) && <div role="tablist" aria-label="公司档案视图" className="industry-library-tabs" onKeyDown={event => {
      const keys = ['ArrowLeft','ArrowRight','Home','End']; if (!keys.includes(event.key)) return;
      event.preventDefault(); const next = event.key === 'Home' ? 'library' : event.key === 'End' ? 'history' : tab === 'library' ? 'history' : 'library';
      setTab(next); setQuery(''); event.currentTarget.querySelector('#library-tab-' + next)?.focus();
    }}>{[['library','公司档案'],['history','历史 AI 任务']].map(([value,label]) => <button key={value} id={'library-tab-' + value} role="tab" aria-selected={tab === value} aria-controls="library-panel" tabIndex={tab === value ? 0 : -1} onClick={() => {setTab(value);setQuery('');}}>{label}</button>)}</div>}
    <div id={['library','history'].includes(tab) ? 'library-panel' : undefined} role={['library','history'].includes(tab) ? 'tabpanel' : undefined} aria-labelledby={['library','history'].includes(tab) ? 'library-tab-' + tab : undefined}>
    {config?.mode === 'demo' && <div className="industry-demo">离线演示 · 不执行真实检索或飞书上传；实际调研请在 DSH 中安装本插件。</div>}
    {restricted && tab === 'library' ? <SharedCompanyCards key={sharedCards ? 'shared' : 'checking'} enabled={sharedCards}/> : <>
    {tab === 'library' && <div className="industry-overview"><div><span>已收录公司</span><strong>{restricted ? '–' : companies.length}<small>家</small></strong></div><div><span>可选公司</span><strong>{companyCatalog?.length ?? '–'}<small>家</small></strong></div>{!restricted && <StorageOverview syncedAt={syncedAt}
      path={config?.feishuRoot?.locations?.library ? <a href={config.feishuRoot.locations.library.url} target="_blank" rel="noreferrer">指定公司档案文件夹 <ArrowUpRight size={14}/></a> : <>{config?.feishuRoot?.folderUrl ? <a href={config.feishuRoot.folderUrl} target="_blank" rel="noreferrer">指定飞书文件夹 <ArrowUpRight size={14}/></a> : `飞书云盘 / ${config?.feishuRoot?.rootName ?? DEFAULT_FEISHU_ROOT_NAME}`} / 公司追踪 / 公司档案</>}
      description="沿用已有目录 · 一个公司一份文档 · 按维度归档 · 来源可追溯"
      action={<StorageLocation config={config} onSaved={async () => { libraryRevision.current++; setCompanies([]); setSyncError(''); await load(); }}/>}/>}</div>}
    {tab === 'analysis' && <div className="industry-overview"><div><span>友商报告</span><strong>{restricted ? '–' : reports.length}<small>份</small></strong></div><div><span>可对比公司</span><strong>{restricted ? '–' : sourceCompanies.length}<small>家</small></strong></div>{!restricted && <StorageOverview syncedAt={reportsSyncedAt}
      path={config?.feishuRoot?.locations?.analysis?.url || <>{config?.feishuRoot?.folderUrl ? <a href={config.feishuRoot.folderUrl} target="_blank" rel="noreferrer">指定飞书文件夹 <ArrowUpRight size={14}/></a> : `飞书云盘 / ${config?.feishuRoot?.rootName ?? DEFAULT_FEISHU_ROOT_NAME}`} / 公司追踪 / 友商分析</>}
      description="沿用已有目录 · 严格引用公司档案 · 带原始来源 · 可回到 AI 会话"
      action={<StorageLocation config={config} category="analysis"/>}/>}</div>}
    <div className="industry-toolbar"><h2>{tab === 'library' ? '公司档案' : tab === 'analysis' ? '分析报告' : '任务记录'} {!restricted && <span>{tab === 'library' ? cards.length : tab === 'analysis' ? analysisCards.length : tasks.length}</span>}</h2><div><label className="industry-search"><Search size={16}/><input aria-label="搜索" placeholder={tab === 'library' ? '搜索公司名称' : tab === 'analysis' ? '搜索报告、公司或维度' : '搜索任务'} value={query} onChange={e => setQuery(e.target.value)}/></label><button className="industry-icon" aria-label="刷新列表" disabled={refreshing} aria-busy={refreshing} onClick={() => restricted ? requireFeishu('read') : tab === 'analysis' ? refreshReports() : tab === 'library' ? refreshCompanies() : load()}><RefreshCw size={16} className={refreshing ? 'spin' : ''}/></button></div></div>
    {tab === 'history' && <div className="industry-filters">{[['all','全部'],['running','调研中'],['ready','已完成'],['failed','失败'],['interrupted','已中断']].map(([v,l]) => <button className={v === filter ? 'current' : ''} key={v} onClick={() => setFilter(v)}>{l}</button>)}</div>}
    {restricted ? <div className="industry-empty"><Folder size={32}/><h2>绑定飞书后可查看{tab === 'analysis' ? '分析报告' : '历史任务'}</h2><button className="secondary" onClick={() => requireFeishu('read')}>查看{tab === 'analysis' ? '分析报告' : '历史任务'}</button></div> : loading ? <div className="industry-empty"><LoaderCircle className="spin"/>正在读取工作台…</div> : tab === 'library' ? visible.length ? <div className="industry-cards">{visible.map((c,i) => <CompanyCard key={c.name} company={c} index={i} onDelete={setDeletingCompany} onRetry={retry} retrying={retrying.has(c.taskId)}/>)}</div> : <div className="industry-empty"><Building2 size={32}/><h2>{query ? '没有匹配的公司' : '从第一轮调研开始积累'}</h2><p>{query ? '试试其他公司名称。' : '可选择已有公司或新增公司。启动调研后，可在这里查看进度和已保存的档案。'}</p>{!query && <button className="secondary" onClick={begin}><Plus size={16}/>{START_COMPANY_TRACKING}</button>}</div> : tab === 'analysis' ? visibleAnalysis.length ? <div className="industry-cards">{visibleAnalysis.map((r,i) => <article className="industry-company analysis-report" key={r.url ?? r.taskId ?? r.title}><div className="company-top"><span className={'company-monogram color-' + i % 4}><GitCompare size={18}/></span><span className={'company-state ' + (r.status ?? 'published')}>{cardStatus(r)}</span></div>{r.url ? <a className="company-title" href={r.url} target="_blank" rel="noreferrer">{r.title}<ArrowUpRight size={18}/></a> : <div className="company-title">{r.title}</div>}<p className="analysis-companies">{(r.companies ?? []).join(' × ')}</p><div className="company-dimensions">{(r.dimensions ?? []).slice(0,3).map(d => <span key={d}>{d}</span>)}{(r.dimensions ?? []).length > 3 && <span>+{(r.dimensions ?? []).length - 3}</span>}</div>{r.error && <div className="company-conflict"><AlertCircle size={14}/>{r.error}<RepairButton area="company" task={r} hasRetry message={r.error}/></div>}{!r.error && ['failed','interrupted'].includes(r.status) && <RepairButton area="company" task={r} hasRetry message="友商分析未完成"/>}<ReportRetry task={r}/><ReportDelivery url={r.url}/><footer className="document-card-footer"><span>{time(r.updatedAt ?? r.createdAt)}</span><button type="button" className="document-delete" aria-label={'删除友商分析：'+r.title} title="删除友商分析" onClick={()=>setDeletingAnalysis(r)}><Trash2 size={15}/></button>{r.taskId && ['failed','interrupted'].includes(r.status) && <button type="button" disabled={retrying.has(r.taskId)} onClick={()=>retry({id:r.taskId})}>{retrying.has(r.taskId) ? '提交中…' : retryLabel(r)}</button>}<button disabled={!r.taskId} onClick={() => { if(r.taskId) location.hash=r.taskId; }}>AI 会话 ↗</button></footer></article>)}</div> : <div className="industry-empty"><GitCompare size={34}/><h2>{query ? '没有匹配的分析报告' : '从已有公司资料开始对比'}</h2><p>{query ? '试试其他报告标题、公司或维度。' : sourceCompanies.length >= 2 ? '选择至少两家已收录公司，生成只引用公司档案的友商分析报告。' : '公司档案中至少需要两家已收录公司，才能开始友商分析。'}</p>{!query && (sourceCompanies.length >= 2 ? <button className="secondary" onClick={beginAnalysis}><GitCompare size={16}/>新建友商分析</button> : <button className="secondary" onClick={() => { setTab('library'); refreshCompanies(); }}><Library size={16}/>去更新公司档案</button>)}</div> : history.length ? <div className="industry-history">{history.map(t => <article key={t.id} id={'task-card-'+t.id} tabIndex={-1}><span className={'task-status ' + t.status}>{status(t)}</span><div><button onClick={() => open(t)}>{t.direction}</button><p>{time(t.createdAt)} · {t.sources === 'web' ? '全网查询' : t.sources}</p>{['failed','interrupted'].includes(t.status) && <RepairButton area="company" task={t} hasRetry message={t.error || '调研任务未完成'}/>}<ReportRetry task={t}/></div>{['failed','interrupted'].includes(t.status) && <button className="secondary" onClick={() => retry(t)}>{retryLabel(t)}</button>}<button className="secondary" onClick={() => open(t)}>继续会话 <ArrowUpRight size={14}/></button></article>)}{cursor && <button className="secondary" onClick={async () => { try { const page = await api('/tasks?limit=100&cursor=' + cursor); setTasks(v => [...v, ...page.items]); setCursor(page.nextCursor); } catch (e) { setError(e.message); } }}>加载更多</button>}</div> : <div className="industry-empty"><History size={30}/><h2>暂无{filter === 'all' ? '' : '匹配的'}任务记录</h2><p>启动调研后，进度与原生会话会保存在这里。</p></div>}
    </>}
    <footer className="industry-foot">每一条信息，都有来源。<span>INDUSTRY RESEARCH WORKSPACE</span></footer></div></section>}
    </main></>}{deletingAnalysis&&<DocumentDeleteModal kind="analysis" target={deletingAnalysis.url??deletingAnalysis.taskId} title={deletingAnalysis.title} scope={config?.documentScope} onClose={()=>setDeletingAnalysis(null)} onRebind={()=>{setDeletingAnalysis(null);setModal('binding-rebind');}} onDeleted={()=>{reportRevision.current++;setReports(items=>items.filter(r=>r.url!==deletingAnalysis.url||!deletingAnalysis.url&&r.taskId!==deletingAnalysis.taskId));setAnalysisTasks(items=>items.filter(t=>t.taskId!==deletingAnalysis.taskId));setDeletingAnalysis(null);}}/>}{deletingCompany&&<DocumentDeleteModal kind="company" target={deletingCompany.url} title={deletingCompany.name} scope={config?.documentScope} onClose={()=>setDeletingCompany(null)} onRebind={()=>{setDeletingCompany(null);setModal('binding-rebind');}} onDeleted={()=>{const url=deletingCompany.url;libraryRevision.current++;hasLibraryResult.current=true;setCompanies(items=>items.filter(c=>c.url!==url));setDeletingCompany(null);}}/>}{modal === 'cli-setup' && <div className="modal-backdrop"><section className="modal" role="dialog" aria-modal="true" aria-label="飞书环境检查"><div className="modal-heading"><h2>飞书环境检查</h2><button aria-label="关闭飞书环境检查" onClick={() => setModal('')}><X size={20}/></button></div><LarkCliSetup onReady={retryFailedReads}/></section></div>}{['binding','binding-bind','binding-rebind','binding-repair'].includes(modal) && <BindingModal onLocateTask={manualSuspended ? undefined : item=>navigateBlockingTask(item)} onOpenTask={manualSuspended ? undefined : item=>navigateBlockingTask(item,true)} onRepaired={notificationTarget ? notificationRepaired : undefined} repair={modal==='binding-repair'} initialAction={modal==='binding-bind' ? 'initial' : modal==='binding-rebind' ? 'rebind' : undefined} onClose={endManagement} onStatus={manualStatus} onBound={endManagement}/>} {modal === 'root' && <RootModal current={config?.feishuRoot} onClose={() => setModal('')} onSaved={result => { libraryRevision.current++; reportRevision.current++; setModal(''); if (result.settings) setConfig(current => current ? { ...current, publicationScopePending: true, feishuRoot: result.settings, feishuTarget: result.settings.folderUrl ? '飞书云盘 / 指定文件夹' : `飞书云盘 / ${result.settings.rootName}` } : current); if (result.library) { hasLibraryResult.current = true; setCompanies(result.library.companies ?? []); setSyncedAt(result.library.syncedAt ?? null); } if (result.import?.status === 'failed') { setSyncNotice(''); setSyncError(result.import.message); if (result.import.code === 'FEISHU_DRIVE_SCOPE_REQUIRED') refreshBinding(); } else { setError(''); setSyncError(''); setSyncNotice(result.import?.message ?? '设置已保存'); } load(); }}/>} {['schedule','research'].includes(modal) && <ResearchModal key={modal === 'schedule' ? scheduleKind : 'research'} kind={modal === 'schedule' ? scheduleKind : null} companyCatalog={companyCatalog} onLoadCompanyCatalog={loadCompanyCatalog} onCompanyOptionChange={changeCompanyOption} onClose={() => setModal('')} onCreated={companyTracked}/>} {modal === 'internal-research' && <InternalMaterialModal directoryName={config?.internalDirectoryName} onClose={() => setModal('')} onCreated={t => { setModal(''); open(t); void reloadMaterials(scopedConfig); load(); }}/>} {modal === 'analysis' && <AnalysisModal companies={sourceCompanies} onCompanyOptionChange={changeCompanyOption} onClose={() => setModal('')} onCreated={t => { setModal(''); open(t); load(); refreshReports(); }}/>}</div></RepairActions.Provider>;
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
 const [companyOptions, setCompanyOptions] = useState([]), [prefs, setPrefs] = useState(null), [selection, setSelectedCompanies] = useState([]), [dimensions, setDimensions] = useState([]), [error, setError] = useState(''), [busy, setBusy] = useState(false);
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
 const removeCompany = name => mutate(async () => {
   setCompanyOptions(await onCompanyOptionChange(name, 'DELETE', true));
   setSelectedCompanies(old => old.filter(value => value !== name));
 });
 const changeDimension = (name, method) => mutate(async () => {
   const saved = await preferenceOption('dimensions', name, method);
   setPrefs(saved);
   if (method === 'POST') setDimensions(old => [...new Set([...old, name])]);
   else if (dimensions.includes(name)) setDimensions(old => old.filter(value => value !== name));
 });
 const editingDisabled = busy || saving;
 const canSubmit = !editingDisabled && prefs && selectedCompanies.length >= 2 && selectedCompanies.length <= 60 && dimensions.length > 0 && dimensions.length <= 60;
 async function submit(e) {
   e.preventDefault(); if (lock.current || !canSubmit) return;
   lock.current = true; setBusy(true); setError('');
   try {
     const task = await api('/analysis/tasks', { method: 'POST', headers: { 'Idempotency-Key': key.current }, body: JSON.stringify({ companies: selectedCompanies, dimensions, ...(extra ? { requirements: extra } : {}) }) });
     onCreated(task);
   } catch (e) { setError(e.message); } finally { lock.current = false; setBusy(false); }
 }
 return <div className="industry-modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget && !lock.current) onClose(); }}>
   <section ref={dialog} className="industry-modal" role="dialog" aria-modal="true" aria-labelledby="analysis-modal-title">
     <header><span><GitCompare size={18}/> 友商对比</span><button disabled={editingDisabled} aria-label="关闭友商分析配置" onClick={onClose}><X size={20}/></button></header>
     <h2 id="analysis-modal-title">新建友商分析</h2><p>只从公司档案已有公司文档中提取资料。未收录的公司不可选；资料不足时会在报告正文中标注，不使用库外信息补全。</p>
     <form onSubmit={submit}><fieldset disabled={editingDisabled || !prefs} className="industry-form-fields">
       <ChoiceGroup title="调研公司" values={companyOptions} unavailable={unavailable} selected={selectedCompanies} onChange={setSelectedCompanies} onRemove={removeCompany}/>
       {prefs && <ChoiceGroup title="对比维度" values={prefs.dimensions} selected={dimensions} onChange={setDimensions} onAdd={v => changeDimension(v, 'POST')} onRemove={v => changeDimension(v, 'DELETE')}/>}
       <label className="industry-field">其他要求 <small>选填</small><textarea maxLength={2000} placeholder="如：使用框图对比公司营收增长趋势" value={requirements} onChange={e => setRequirements(e.target.value)}/></label>
       <label className="industry-field">任务 Prompt <small>预览</small><textarea className="industry-prompt" readOnly value={generated}/></label>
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
  const [requirements,setRequirements] = useState(''), [error,setError] = useState(''), [busy,setBusy] = useState(false);
  const [savedPlan,setSavedPlan] = useState(null), [timingChanged,setTimingChanged] = useState(false);
  const [time,setTime]=useState('10:00'), [weekday,setWeekday]=useState(5), [available,setAvailable]=useState(true);
  const key = useRef(crypto.randomUUID()), lock = useRef(false), dialog = useRef(null);
  const [saving, mutate] = useOptionMutation(lock, setError);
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
        if (research) {
          setCompanies(research.companies);
          setRequirements(research.requirements);
          setTime(plan.time); setWeekday(plan.weekday); setSavedPlan(plan);
        }
      }
    }).catch(e => { if (live) setError(e.message); });
    const previous = document.activeElement;
    dialog.current?.querySelector('button')?.focus();
    const listener = e => {
      if (e.key === 'Escape' && !lock.current) onClose();
      if (e.key !== 'Tab') return;
      const els = [...dialog.current.querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled)')];
      const first = els[0], last = els.at(-1);
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', listener);
    return () => { live=false; document.removeEventListener('keydown',listener); previous?.focus(); };
  }, []);
  const researchPromptInput = {kind,companies,dimensions,sources,requirements:requirements.trim()};
  const generated = scheduled ? briefingPrompt(researchPromptInput,{display:'时间范围'}) : industryPrompt(researchPromptInput);
  const changeTiming = setter => value => { setter(value); setTimingChanged(true); };
  const changeCompany = (name, method) => mutate(async () => {
    await onCompanyOptionChange(name, method);
    if (method === 'POST') setCompanies(old => [...new Set([...old, name])]);
    else if (!initialResearch?.companies.includes(name) && companies.includes(name)) setCompanies(old => old.filter(value => value !== name));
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
    if (method === 'POST') setter(old => [...new Set([...old, value])]);
    else if (!initialResearch?.[field].includes(value) && selected.includes(value)) setter(old => old.filter(item => item !== value));
  });
  const editingDisabled = busy || saving;
  const canSubmit = !editingDisabled && prefs && companyCatalog && (!scheduled || available) &&
    [companies, dimensions, sources].every(values => values.length > 0 && values.length <= 60);
  async function submit(e) {
    e.preventDefault();
    if (lock.current || !canSubmit) return;
    lock.current=true; setBusy(true); setError('');
    const research = {companies,dimensions,sources,requirements};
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
      <p>选择研究范围，已有资料将自动去重合并。单次调研超过 {RESEARCH_TIMEOUT_MINUTES} 分钟未完成时标记失败，已完成文档保留。</p>
      {!scheduled && <p>在 DSH 提交本次调研时，尚未设置的公司日报和周报将自动启用（北京时间每天 10:00、每周五 10:00）。已有计划不变。</p>}
      <form onSubmit={submit}><fieldset disabled={editingDisabled || !prefs || !companyCatalog} className="industry-form-fields">
        {scheduled&&<>
          <label className="industry-field">发送时间（北京时间）<input type="time" required value={time} onChange={e=>changeTiming(setTime)(e.target.value)}/></label>
          {kind==='weekly'&&<label className="industry-field">每周<select value={weekday} onChange={e=>changeTiming(setWeekday)(Number(e.target.value))}>{['一','二','三','四','五','六','日'].map((v,i)=><option key={v} value={i+1}>周{v}</option>)}</select></label>}
          <p>保存后按设置的时间自动追踪，每次执行时使用当期时间范围。</p>
          {savedPlan?.enabled&&<div><button type="button" className="secondary" onClick={stopSchedule}>{kind==='daily' ? '关闭每日追踪' : '关闭每周追踪'}</button></div>}
          {!timingChanged&&savedPlan?.nextRunAt&&<p role="status">下次执行：{new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'long',day:'numeric',weekday:'short',hour:'2-digit',minute:'2-digit'}).format(new Date(savedPlan.nextRunAt))}（北京时间）</p>}
          {!timingChanged&&savedPlan?.todayTimePassed&&<p role="status">今天的发送时间已过。若服务在发送时间正常运行，本日不会补跑；若 DSH 在发送时间关闭，重启后会自动补发。</p>}
          {!available&&<p role="alert">当前宿主未启用官方 Schedule 服务。<RepairButton area="workbench"/></p>}
        </>}
        <ChoiceGroup title="调研公司" values={companyCatalog ?? []} legacy={initialResearch?.companies} selected={companies} onChange={setCompanies} onAdd={v=>changeCompany(v,'POST')} onRemove={v=>changeCompany(v,'DELETE')}/>
        {prefs&&<>
          <ChoiceGroup title="调研维度" values={prefs.dimensions} legacy={initialResearch?.dimensions} selected={dimensions} onChange={setDimensions} onAdd={v=>changePreference('dimensions',v,'POST')} onRemove={v=>changePreference('dimensions',v,'DELETE')}/>
          <ChoiceGroup title="数据源" values={prefs.sources} legacy={initialResearch?.sources} selected={sources} onChange={setSources} onAdd={v=>changePreference('sources',v,'POST')} onRemove={v=>changePreference('sources',v,'DELETE')}/>
        </>}
        <label className="industry-field">其他要求<textarea maxLength={2000} placeholder="例如：优先补充最近一年的融资和产品发布信息，注明原始出处" value={requirements} onChange={e=>setRequirements(e.target.value)}/></label>
        <label className="industry-field">任务 Prompt <small>预览</small><textarea className="industry-prompt" readOnly value={generated}/></label>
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
        body: JSON.stringify({ directoryName, sourceType, source: source.trim(), requirements }),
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
          try { const file = await pickHostFile({signal:pickerController.current.signal}); if (file) setSource(file.path); }
          catch (cause) { if (!pickerController.current.signal.aborted) setError(cause.message); }
          finally {setPicking(false);}
        }}>{picking ? '正在选择…' : '选择本地文件'}</button>
        <small>单个文件不超过 100 MB，使用原始路径，不复制本地文件。</small>
      </div> : <label className="industry-field">网络资料链接
        <input required maxLength={4000} type="url" placeholder="https://…" value={source} onChange={event => setSource(event.target.value)}/>
      </label>}
      <label className="industry-field">其他要求
        <textarea maxLength={2000} placeholder="例如：重点核对产品发布时间、融资金额和说话人身份" value={requirements} onChange={event => setRequirements(event.target.value)}/>
      </label>
      <label className="industry-field">任务 Prompt <small>预览</small>
        <textarea className="industry-prompt" readOnly value={generated}/>
      </label>
      <p className="ai-config-hint">保存原始资料、逐字稿和会议纪要；提及调研公司时自动去重更新公司档案。</p>
      {error && <p className="industry-error" role="alert">{error}</p>}
    </fieldset><footer><span>{sourceType === 'local' ? '本地文件' : '网络资料'} · 结果仅存飞书</span><button className="primary" disabled={busy || picking || !source.trim()}>{busy ? <LoaderCircle className="spin" size={16}/> : <FileText size={16}/>}启动</button></footer></form>
  </section></div>;
}
