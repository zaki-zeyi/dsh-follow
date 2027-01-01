import { topicProblem, validateTopic } from '../server/topic-validation.mjs';
import { englishPrompt, englishRange } from '../server/report-language.mjs';
import { displayError, feishuRootName, storagePath, isEnglish, tr, dateLocale, workbenchFetch } from './locale.mjs';
import { SubmissionError, RepairButton, retryLabel, useDriveCheck } from './RepairButton.jsx';
import { byLaunchTime } from './card-order.mjs';
import { ReportDelivery, ReportRetry } from './ReportDelivery.jsx';
import { GettingStarted } from './GettingStarted.jsx';
import { StorageOverview } from './StorageOverview.jsx';
import { StorageLocation } from './StorageLocation.jsx';
import { ChoiceGroup } from './ChoiceGroup.jsx';
import React, { useEffect, useRef, useState } from 'react';
import { FileText, ArrowUpRight, Settings2, Tag, Trash2 } from 'lucide-react';
import { TOPIC_FOLDER, topicPrompt, topicDailyPrompt, canRetryTopicDaily } from '../server/topic-defaults.mjs';
import { isDailyForDate } from '../server/daily-date.mjs';
import { digestPromptForRequirements } from '../server/topic-digest-prompt.mjs';
import { DEFAULT_RESEARCH_SOURCE } from '../server/industry-defaults.mjs';
import { RESEARCH_TIMEOUT_MINUTES } from '../server/product.mjs';
import { topicRangeError, wholeDayTopicRange } from '../server/topic-window.mjs';
import { TrackingCheckbox } from './TrackingCheckbox.jsx';
import { createTabStore } from './tab-store.mjs';
import { useTabCount, useTabEntry, useTabPolling } from './use-tab-store.js';
import { NotificationRetry } from './NotificationRetry.jsx';
import './topic-history.css';
const store=createTabStore({ selectExtra: value => ({
  digest: value?.digest ?? null,
  digestDate: value?.digestDate ?? null,
  generation: value?.digestGeneration ?? null,
  digestArchivedTaskId: value?.digestArchivedTaskId ?? null,
  digestRequirements: typeof value?.digestPrompt === 'string' ? value.digestRequirements ?? '' : null,
  digestRetryable: value?.digestRetryable === true,
  companyDailyEnabled: value?.companyDailyEnabled === true,
  missingDailyCount: value?.missingDailyCount ?? 0,
  digestCanCreate: value?.digestCanCreate === true,
}) });
const digestIsActive = generation => ['preparing', 'start_failed', 'queued', 'running', 'waiting', 'retrying',
  'retry_queued', 'archiving', 'archive_failed', 'notifying', 'notification_failed'].includes(generation?.status);
async function api(path,options={}){const r=await workbenchFetch('/api'+path,{...options,headers:{'Content-Type':'application/json',...options.headers}});const v=await r.json();if(!r.ok){const error=new Error(v.error??tr('请求失败'));error.code=v.code;throw error;}return v;}
const scopeKey = config => JSON.stringify(['topics', config.cacheSession, config.topicScope ?? config.publicationScope]);
const loaders = {
  cached: () => api('/topics'),
  sync: ({ force }) => api('/topics?refresh=true' + (force ? '&force=true' : '')),
};
export function useTopicCount(config, active) {
  return useTabCount(store, config ? scopeKey(config) : null, loaders, active, items => items);
}
const selectedTopics=new Map();
const DEFAULT_TOPIC_DAILY_TIME = '10:00';
const taskStatus=t=>t.status==='running'&&t.stage==='dispatch'?tr('等待发送重试 Prompt'):t.status==='running'&&t.stage==='waiting_save'?tr('等待保存'):t.status==='running'&&t.stage==='saving'?tr('正在保存'):({ready:tr('已完成'),queued:tr('排队中'),running:tr('调研中'),failed:tr('失败'),interrupted:tr('已中断')})[t.status]??t.status;
export function Topics({setup,onLocationChange,restricted,requireFeishu,initialIntent,config,onOpen,onRetry,onFixNotification,onRebind}){
 const key=restricted ? null : scopeKey(config);
 const selectionKey=restricted ? null : JSON.stringify([config.cacheSession,config?.topicSelectionScope??key]);
 const firstAction = useRef(initialIntent);
 const [query,setQuery]=useState(''),[modal,setModal]=useState(() => initialIntent === 'topic-create' ? {key} : null),[deleting,setDeleting]=useState(null),[error,setError]=useState(''),[selected,setSelected]=useState(()=>firstAction.current || restricted ? null : selectedTopics.get(selectionKey)??null);
 const [batchRetry, setBatchRetry] = useState(null);
 const [restrictedFailures, setRestrictedFailures] = useState(0);
 const [periodNotice,setPeriodNotice]=useState(null);
 const [autoDailyNotice, setAutoDailyNotice] = useState(null);
 const [historyKey, setHistoryKey] = useState(initialIntent === 'digest-history' ? key : null);
 const historyOpen = historyKey === key && Boolean(config?.topicScope);
 const historyButton = useRef(null), restoreHistoryFocus = useRef(false);
 const batchInFlight = useRef(false), currentKey = useRef(key);
 useEffect(() => {
   currentKey.current = key;
   setModal(current=>current?.key===key?current:null);
   return () => { currentKey.current = null; };
 }, [key]);
 useEffect(()=>{setSelected(firstAction.current || restricted ? null : selectedTopics.get(selectionKey)??null); firstAction.current = null;setQuery('');},[selectionKey]);
 useEffect(() => { setHistoryKey(current => current === key ? current : null); }, [key]);
 useEffect(() => {
   if (!historyOpen && restoreHistoryFocus.current) {
     restoreHistoryFocus.current = false;
     historyButton.current?.focus();
   }
 }, [historyOpen]);
 const state=useTabEntry(store,key,loaders),items=state.items;
 const active=items.some(t=>t.autoDaily?.status==='pending'||(t.autoDaily?.status==='waiting_root'&&t.totalReport?.status==='ready')||[t.totalReport,...(t.dailyReports??[])].some(r=>r&&['queued','running'].includes(r.status)));
 const generation = state.extra?.generation;
 useTabPolling(store,key,loaders,active || digestIsActive(generation) ? 4000 : 30000);
 useEffect(() => {
   if (!restricted) return;
   let live = true;
   const check = () => api('/topic-daily-failures')
     .then(({count}) => { if (live) setRestrictedFailures(count); }).catch(() => {});
   void check();
   const timer = setInterval(check,30000);
   return () => { live = false; clearInterval(timer); setRestrictedFailures(0); };
 }, [restricted]);
 const topic=items.find(t=>t.topic.topicId===selected);
 const select=id=>{selectedTopics.set(selectionKey,id);setSelected(id);setQuery('');};
 const begin=()=>requireFeishu('topic-create', () => { if(currentKey.current===key)setModal({key}); });
 const editDaily = group => setModal({
   key, scheduled: true, task: { ...group, topic: { ...group.topic, prompt: undefined } },
 });
 function scheduleChanged(id, plan) {
   const current=store.get(key).items.find(item=>item.topic.topicId===id);
   if(current)store.replaceItem(key,current.id,{id:current.id,schedule:plan,autoDaily:undefined});
   if(currentKey.current===key){
     setAutoDailyNotice(null);
     setPeriodNotice(plan?.periodChanged ? {key,id,date:deliveryDate} : null);
   }
   return store.reload(key,loaders,{supersede:true});
 }
 async function toggleDaily(group, enabled) {
   const {topicId,question,sources,requirements}=group.topic;
   const path='/topics/'+topicId+'/schedule?'+new URLSearchParams({scope:config.topicScope});
   let plan;
   if (enabled) {
     const saved=await api(path);
     if(currentKey.current!==key)return;
     const research=saved.research ?? {question,sources:sources?.length?sources:[DEFAULT_RESEARCH_SOURCE],requirements};
     plan=saved.enabled?saved:await api(path,{method:'PUT',body:JSON.stringify({
       time:saved.time??DEFAULT_TOPIC_DAILY_TIME,range:saved.range??wholeDayTopicRange(saved.lookbackDays),research,enabled:true,
     })});
   } else {
     plan=await api(path,{method:'DELETE'});
   }
   await scheduleChanged(topicId,plan);
 }
 const refresh=()=>restricted ? requireFeishu('read') : store.refresh(key,loaders);
 const total=topic?.totalReport;
 const deliveryDate = state.extra?.digestDate;
 const hasRetryableDaily = deliveryDate && items.some(group => !group.deletion &&
   (group.dailyReports?.some(report => canRetryTopicDaily(report,deliveryDate)) || group.dailyDispatchFailures?.some(f => f.date === deliveryDate)));
 const digestRetryable = state.extra?.digestRetryable;
 const canRetry = Boolean(config?.topicScope && (hasRetryableDaily || state.extra?.missingDailyCount || digestRetryable));
 const batch = batchRetry?.key === key ? batchRetry : null;

 async function retryFailedDailies(failure) {
   if (batchInFlight.current || (failure ? !config?.topicScope : !canRetry)) return;
   batchInFlight.current = true;
   setBatchRetry({key, pending:true});
   try {
     const path = failure ? '/topics/'+failure.topicId+'/daily-retry' : '/topics/retry-failed-dailies';
     const result = await api(path, {
       method:'POST', body:JSON.stringify({scope:config.topicScope,...(failure ? {date:failure.date} : {})}),
     });
     if (currentKey.current === key) {
       await store.reload(key, loaders, {supersede:true});
     }
     setBatchRetry({key, ...result});
   } catch (error) {
     setBatchRetry({key, error:error.message});
   } finally {
     batchInFlight.current = false;
   }
 }
 const resumeBatch = useRef(initialIntent === 'topic-retry');
 useEffect(() => {
   if (!resumeBatch.current || state.status !== 'ready') return;
   resumeBatch.current = false;
   if (canRetry) void retryFailedDailies();
   else setError(state.error || tr('当前没有可重试的日报或汇总。'));
 }, [state.status, canRetry]);
 if (historyOpen) return <TopicDigestHistory key={key} scope={config.topicScope} onBack={() => {
   restoreHistoryFocus.current = true;
   setHistoryKey(null);
 }}/>;
 return <section className="industry-content"><p className="industry-eyebrow">INDUSTRY INTELLIGENCE / 05</p>{selected&&<button className="secondary" onClick={()=>select(null)}>{tr("← 返回主题列表")}</button>}<div className="industry-heading"><div><h1>{selected?topic?.topic.question??tr('正在读取主题…'):tr('主题追踪')}</h1><p>{selected?tr('主题初始总报与每期日报，分别保留研究成果和对应会话。'):tr('定制主题要求，每日追踪信息。')}</p></div>{selected&&topic?<button className="primary" onClick={()=>editDaily(topic)}>{tr("设置日报")}</button>:<div>
   <button type="button" className="secondary" title={tr("仅重试今天应发送的主题日报和汇总（北京时间）")} disabled={Boolean(batch?.pending)||(!restricted&&!canRetry)} onClick={() => requireFeishu('topic-retry', retryFailedDailies)}>
     {batch?.pending?tr('正在提交重试…'):tr('日报一键重试')}
   </button>
   <button className="primary" onClick={begin}>{tr("启动主题追踪")}</button>
 </div>}</div>
 <GettingStarted setup={setup} items={items} selected={selected} companyDaily={state.extra?.companyDailyEnabled}
   onResearch={begin} onDaily={editDaily}/>
 {!selected && <TopicDigestCard key={key} restricted={restricted} requireFeishu={requireFeishu} initialIntent={initialIntent} loaded={state.status === 'ready'} loadError={state.error} digest={state.extra?.digest} digestDate={state.extra?.digestDate}
    generation={generation} archivedTaskId={state.extra?.digestArchivedTaskId} digestRequirements={state.extra?.digestRequirements}
    digestRetryable={digestRetryable} digestCanCreate={state.extra?.digestCanCreate} scope={config?.topicScope}
    historyButton={historyButton} onHistory={() => requireFeishu('digest-history', () => setHistoryKey(key))} onOpen={onOpen} onChanged={() => {
      if (currentKey.current === key) return store.reload(key, loaders, { supersede:true });
    }}/> }
  {!restricted && <TopicStorage config={config} topicId={topic?.topic?.topicId} onSaved={async () => {
    await onLocationChange();
    await store.reload(key, loaders, {supersede:true});
  }} root={config?.feishuRoot} detail={Boolean(selected)} topicPath={topic?.topicPath} syncedAt={state.syncedAt}/>}
  {periodNotice && periodNotice.key===key && periodNotice.date===deliveryDate && (!selected || selected===periodNotice.id) && <p role="status">{tr("日报设置已保存。如今天已有原时段日报，将保留原文档，新时段从下一期生效。")}</p>}
  {topic?.autoDaily?.status==='waiting_root'&&<p role="status">{tr("首次总报保存并核对目录后，将尝试开启主题日报。")}</p>}
  {topic?.autoDaily?.status==='pending'&&<p role="status">{tr("调研已提交，正在后台设置每日 ")}{topic.autoDaily.time}{tr(" 的主题日报…")}</p>}
  {selected&&(topic?.autoDaily?.status==='unconfirmed'||(autoDailyNotice?.scope===selectionKey&&autoDailyNotice.topicId===selected))&&!topic?.schedule?.enabled&&<p className="industry-error" role="alert">{tr("调研已提交，未能确认启用主题日报，可在「设置日报」中手动开启。")}</p>}
  <div className="industry-toolbar">{!selected&&<label className="industry-search"><input aria-label={tr("搜索主题")} placeholder={tr("搜索主题")} value={query} onChange={e=>setQuery(e.target.value)}/></label>}<button disabled={Boolean(state.syncing)} onClick={refresh}>{state.syncing?tr('同步中…'):tr('刷新')}</button></div>{(error||state.error||state.syncError)&&<div role="alert" className="industry-error">{displayError(error||state.error||state.syncError)}<button onClick={refresh}>{tr("重试同步")}</button>{!error && <RepairButton area="workbench"/>}</div>}
 {restricted && restrictedFailures > 0 && <p role="alert" className="industry-error">{tr("今天有 ")}{restrictedFailures}{tr(" 期主题日报启动失败。连接飞书后可查看详情并重试。")}</p>}
 {batch?.error&&<p role="alert" className="industry-error">{displayError(batch.error)}</p>}
 {batch?.accepted!==undefined&&<TopicBatchResult result={batch}/>}
 {!selected?<><div className="industry-cards">{byLaunchTime(items.filter(t=>t.topic.question.includes(query))).map(t=><TopicCard key={key+t.topic.topicId} task={t} onToggle={config?.topicScope?toggleDaily:null} deliveryDate={deliveryDate} onOpen={onOpen} onSelect={()=>select(t.topic.topicId)} onDaily={editDaily} onDelete={()=>setDeleting(t)}/>)}</div>{!items.length&&<div className="industry-empty"><h2>{restricted ? tr('绑定飞书后可查看已追踪的主题') : state.status!=='ready'||state.syncing?tr('正在读取主题追踪…'):tr('暂无追踪主题')}</h2><p>{tr("启动主题追踪后，可在这里查看每个主题的初始总报与日报。")}</p></div>}</>:topic?<><h2 className="topic-section-heading">{tr("主题初始总报")}</h2><div className="industry-cards">{total?<TopicReportCard task={total} title={tr("初始总报")} onOpen={onOpen} onRetry={onRetry} onFixNotification={onFixNotification} onUpdated={()=>store.reload(key,loaders)}/>:<div className="industry-empty"><h3>{tr("暂无主题初始总报")}</h3><button className="secondary" onClick={()=>setModal({key,task:topic,scheduled:false})}>{tr("生成主题初始总报")}</button></div>}</div>{topic.schedule?.enabled&&<p className="card-meta">{tr("主题日报 · 每天 ")}{topic.schedule.time}{tr("（北京时间）")}</p>}<h2 className="topic-section-heading">{tr("主题日报 ")}<small>{topic.dailyReports.length}{tr(" 份")}</small></h2><div className="industry-cards">{(topic.dailyDispatchFailures??[]).map(failure=><DailyDispatchFailure
   key={failure.date} failure={failure} pending={Boolean(batch?.pending)}
   onRetry={() => requireFeishu('topic-daily-retry', () => retryFailedDailies(failure))}/>)}{topic.dailyReports.map(t=><TopicReportCard key={t.id} task={t} title={(isEnglish()?englishRange(t.topic.window?.display):t.topic.window?.display)??t.direction} daily onOpen={onOpen} onRetry={onRetry} onFixNotification={onFixNotification} onUpdated={()=>store.reload(key,loaders)}/>)}</div>{!topic.dailyReports.length&&!topic.dailyDispatchFailures?.length&&<div className="industry-empty"><h3>{tr("暂无主题日报")}</h3><p>{tr("设置主题日报后，每期报告都会独立保留在这里。")}</p></div>}</>:<div className="industry-empty">{state.status==='ready'?tr('当前目录没有此主题，请返回主题列表。'):tr('正在读取主题…')}</div>}
 {deleting&&<TopicDeleteModal task={deleting} scope={config?.topicScope} onRebind={()=>{setDeleting(null);onRebind?.();}} onClose={()=>setDeleting(null)} onDeleted={async()=>{setDeleting(null);store.removeItem(key,deleting.id);await store.reload(key,loaders);}}/>}
 {modal?.key===key&&<TopicModal task={modal.task} scheduled={modal.scheduled} scope={config?.topicScope} onClose={()=>setModal(null)} onSaved={t=>{
   setModal(null);
   if(modal.scheduled)return scheduleChanged(modal.task.topic.topicId,t);
   store.reload(key,loaders,{supersede:true});
    select(t.topic.topicId);
    if(t.autoDaily?.status==='unconfirmed'){
      setAutoDailyNotice({scope:selectionKey,topicId:t.topic.topicId});
      return;
    }
    onOpen(t);
 }}/>}</section>;
}
function TopicStorage({config, topicId, onSaved, root, detail, topicPath, syncedAt}) {
  const custom = root?.locations?.[topicId ?? 'topics'];
  const rootName = detail ? topicPath?.rootName : storagePath(config, 'topics', TOPIC_FOLDER);
  const folderName = detail ? topicPath?.folderName : null;
  const path = custom ? <a href={custom.url} target="_blank" rel="noreferrer">{detail ? tr('指定主题文件夹 · ') + custom.question : tr('指定主题追踪文件夹')}</a> : rootName ? <>{tr("飞书云盘 / ")}{root?.folderUrl
        ? <a href={root.folderUrl} target="_blank" rel="noreferrer">{tr("指定文件夹")}</a>
        : root ? feishuRootName(root) : tr('飞书根目录')} / {rootName}{folderName && ` / ${folderName}`}</>
        : tr('存储位置待确认');
  const action = detail
    ? topicId && <StorageLocation key={topicId} config={config} topicId={topicId} onSaved={onSaved}/>
    : <StorageLocation config={config} category="topics" onSaved={onSaved}/>;
  return <StorageOverview path={path} action={action} syncedAt={syncedAt}
    description={detail && !rootName && tr('已保存文档的实际位置以飞书中的记录为准。')}/>;
}

function TopicBatchResult({result:{accepted, rejected, digestRetry}}) {
  const dailyResult = accepted > 0 ? tr`已提交 ${accepted} 份主题日报重试。`
    : rejected.length ? tr('本次未提交任何主题日报。') : '';
  const digestResult = {
    submitted: tr('汇总重试已排队，将向日报汇总的 AI 会话发送 Prompt。'),
    waiting: tr('日报汇总正在等待日报补齐，全部恢复后将自动重试。'),
    archive: tr('已提交汇总归档重试，将复用现有草稿或飞书文档。'),
    notification: tr('已提交汇总通知重试，将使用已归档的飞书文档。'),
  }[digestRetry];
  return <div className="topic-batch-result">
    <p role="status">{[dailyResult, rejected.length ? tr`${rejected.length} 份未能提交。` : '', digestResult]
      .filter(Boolean).join(' ') || tr('当前没有可重试的主题日报或汇总。')}</p>
    {rejected.length > 0 && <details><summary>{tr("查看未提交原因")}</summary><ul>{rejected.map(report=><li key={report.id}>{report.title}：{displayError(report.error)}</li>)}</ul></details>}
  </div>;
}

const digestStates = () => ({
  preparing: [tr('正在准备 AI 会话'), '', 'active'],
  start_failed: [tr('会话尚未创建'), '', 'failed'],
  queued: [tr('排队中'), tr('汇总任务等待处理。'), 'active'],
  running: [tr('生成中'), tr('完成后会发送飞书通知。'), 'active'],
  waiting: [tr('等待日报'), tr('主题日报尚未全部生成，补齐后会继续汇总。'), 'waiting'],
  retry_queued: [tr('等待发送 Prompt'), tr('正在等待 DSH 接收汇总重试指令。'), 'waiting'],
  retrying: [tr('等待重试'), tr('汇总生成尚未完成，系统会继续重试。'), 'waiting'],
  archiving: [tr('归档中'), tr('正在保存汇总稿并核对飞书文档。'), 'active'],
  archive_failed: [tr('归档待核对'), tr('汇总稿已保留，系统会继续尝试归档。'), 'failed'],
  notifying: [tr('通知中'), tr('汇总已归档，正在发送飞书通知。'), 'active'],
  notification_failed: [tr('通知待确认'), tr('汇总已归档，请查看卡片上的飞书推送状态。'), 'failed'],
  failed: [tr('失败'), tr('汇总生成失败。'), 'failed'],
  interrupted: [tr('已中断'), tr('汇总任务已中断。'), 'failed'],
  sent: [tr('已完成'), tr('汇总已生成并发送飞书通知。'), 'done'],
  archived: [tr('已完成'), tr('可打开已存档的飞书文档。'), 'done'],
  idle: [tr('未生成'), tr('本期尚无汇总任务。'), 'idle'],
});

function DigestStatus({task, label, date, status, retryable, startIssue, deliveryIssue}) {
  const [text, detail, tone] = digestStates()[status] ?? [status, '', 'idle'];
  const note = [status === 'start_failed' ? startIssue : deliveryIssue ?? detail,
    tone === 'failed' && retryable && tr('可通过上方“日报一键重试”提交。')].filter(Boolean).join(' ');
  return <p className="topic-digest-status">
    <span>{label}{date && <> · <time dateTime={date}>{date}</time></>}</span>
    <strong className={'topic-digest-badge '+tone}>{text}</strong>
    {note && <span>{note}</span>}
    {['failed','interrupted'].includes(status) && <RepairButton area="topic" task={task} message={note || text}/>}
    {status === 'archive_failed' && <RepairButton area="storage" message={note || text}/>}
  </p>;
}

function TopicDigestHistory({scope, onBack}) {
  const [attempt, retry] = useState(0), [result, setResult] = useState(null), [error, setError] = useState('');
  const heading = useRef(null);
  useEffect(() => { heading.current?.focus(); }, []);
  useEffect(() => {
    const controller = new AbortController(), {signal} = controller;
    const read = params => api('/topics/digest/history?' + new URLSearchParams({scope, ...params}), {signal});
    read(attempt ? {} : {snapshot:'true'}).then(async data => {
      if (signal.aborted) return;
      setResult(data);
      if (data.refresh) {
        const latest = await read({});
        if (!signal.aborted) setResult(latest);
      }
    }).catch(failure => {
      if (!signal.aborted) setError(failure.message);
    });
    return () => controller.abort();
  }, [scope, attempt]);

  return <section className="industry-content topic-digest-history">
    <p className="industry-eyebrow">INDUSTRY INTELLIGENCE / 05</p>
    <button type="button" className="secondary" onClick={onBack}>{tr("← 返回主题列表")}</button>
    <div className="industry-heading"><div>
      <h1 ref={heading} tabIndex={-1}>{tr("历史汇总日报")}</h1>
      <p>{tr("查看已存档的主题日报汇总，阅读正文请打开飞书原文。")}</p>
    </div></div>
    {error ? <div role="alert" className="industry-error">{displayError(error)}<button type="button" onClick={() => {setError('');retry(n => n + 1);}}>{tr("重试读取")}</button><RepairButton area="storage"/></div>
      : !result ? <p role="status">{tr("正在读取历史汇总日报…")}</p> : <>
        {result.refresh && <p role="status">{tr("正在同步最新汇总日报…")}</p>}
        {result.hasConflicts && <p role="status" className="industry-error">{tr("发现日期或文档链接无法核对的汇总，已略过，请在飞书中核对。")}</p>}
        {result.items.length ? <div className="industry-cards">
          {result.items.map(({date, url}) => <article className="industry-company topic-digest-history-card" key={date}>
            <div className="company-top"><span className="company-monogram" aria-hidden="true">{tr("汇")}</span></div>
            <h2>{tr("汇总日报 · ")}<time dateTime={date}>{date}</time></h2>
            <a className="company-title" href={url} target="_blank" rel="noreferrer" aria-label={tr`打开飞书原文：${date} 汇总日报`}>{tr("打开飞书原文 ")}<ArrowUpRight size={14} aria-hidden="true"/>
            </a>
            <ReportDelivery url={url}/>
          </article>)}
        </div> : !result.refresh && <div className="industry-empty"><h2>{result.hasConflicts ? tr('暂无可核对的汇总日报') : tr('暂无历史汇总日报')}</h2></div>}
      </>}
  </section>;
}

function TopicDigestCard({restricted, requireFeishu, initialIntent, loaded, loadError, digest, digestDate, generation, archivedTaskId, digestRequirements, digestRetryable, digestCanCreate, scope,
  historyButton, onHistory, onOpen, onChanged}) {
  const [editingRequirements, setEditingRequirements] = useState(null);
  const [savedRequirements, setSavedRequirements] = useState(digestRequirements ?? null);
  const [saved, setSaved] = useState(false);
  const [conversation, setConversation] = useState(null);
  const [startPending, setStartPending] = useState(false), [startError, setStartError] = useState('');
  const opening = useRef(false), starting = useRef(false), live = useRef(false);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  useEffect(() => { setSavedRequirements(digestRequirements ?? null); }, [digestRequirements]);

  // The document link is the latest archive, not necessarily the output of
  // the task shown here, even when the dates match.
  const sameDayArchive = Boolean(digest?.url && digest.date === digestDate);
  const historicalGeneration = generation?.date && digestDate && generation.date !== digestDate ? generation : null;
  const currentGeneration = historicalGeneration ? null : generation;
  const currentStatus = currentGeneration?.status ?? (sameDayArchive ? 'archived' : 'idle');
  const canCreate = Boolean(scope && digestCanCreate && !sameDayArchive);
  // A preflight state has no conversation. Keep the previous document link,
  // but do not present the archived conversation as this attempt's session.
  const preSession = ['preparing', 'start_failed'].includes(generation?.status);
  const taskId = preSession ? null : generation?.taskId ?? archivedTaskId;
  const archiveConversation = taskId && !generation?.taskId && digest?.date
    ? tr`打开 ${digest.date} 已存档汇总的 AI 会话` : undefined;
  const request = conversation?.taskId === taskId ? conversation : null;

  async function startDigest() {
    if (!canCreate || starting.current) return;
    starting.current = true;
    setStartPending(true);
    setStartError('');
    try {
      const {task} = await api('/topics/digest/start', { method:'POST', body:JSON.stringify({scope}) });
      if (!task?.id) throw new Error(tr('未能取得汇总会话，请刷新主题列表后再试'));
      if (live.current) onOpen(task);
    } catch (error) {
      if (live.current) setStartError(error.message);
    } finally {
      await onChanged();
      starting.current = false;
      if (live.current) setStartPending(false);
    }
  }

  // Restore an action only with metadata from the newly verified workspace.
  const resume = useRef(initialIntent);
  useEffect(() => {
    if (!loaded || !resume.current) return;
    const action = resume.current; resume.current = null;
    if (action === 'digest-start') {
      if (canCreate) void startDigest();
      else setStartError(loadError || tr('当前无法生成新的汇总，请查看本期任务状态。'));
    } else if (action === 'digest-prompt') {
      if (scope && digestRequirements != null) setEditingRequirements(digestRequirements);
      else setStartError(loadError || tr('未能读取当前汇总 Prompt，请刷新后重试。'));
    }
  }, [loaded, canCreate, digestRequirements, scope, loadError]);

  async function openConversation() {
    if (!taskId || opening.current) return;
    opening.current = true;
    setConversation({ taskId, pending:true });
    try {
      const {task} = await api('/tasks/'+encodeURIComponent(taskId));
      if (live.current) onOpen(task);
    } catch (error) {
      if (live.current) setConversation({ taskId, error:error.message });
    } finally {
      opening.current = false;
    }
  }

  const content = <>
    <span className="topic-storage-icon" aria-hidden="true"><FileText size={21}/></span>
    <div className="topic-digest-label">
      <h2>{tr("日报汇总")}</h2>
      {digest?.url ? <span>{tr("已存档文档 · ")}<time dateTime={digest.date}>{digest.date}</time></span> : <span>{tr("全部主题日报生成后，汇总会显示在这里。")}</span>}
    </div>
    {digest?.url && <ArrowUpRight size={16} aria-hidden="true"/>}
  </>;
  return <div className="topic-digest-card">
    {digest?.url ? <a href={digest.url} target="_blank" rel="noreferrer" className="topic-digest-main" aria-label={tr("打开最新日报汇总")}>{content}</a>
      : <div className="topic-digest-main">{content}</div>}
    <div className="topic-digest-actions">
      <button type="button" className="secondary" ref={historyButton} disabled={(!scope && !restricted) || startPending || request?.pending} onClick={onHistory}>{tr("历史汇总日报")}</button>
      <button type="button" className="secondary topic-digest-settings" disabled={!restricted && (!scope || savedRequirements == null)} onClick={()=>requireFeishu('digest-prompt', () => {setSaved(false);setEditingRequirements(savedRequirements);})}>
        <Settings2 size={16} aria-hidden="true"/>{tr("设置汇总 Prompt")}</button>
      {taskId && <button type="button" className="secondary" title={archiveConversation} disabled={request?.pending} onClick={openConversation}>
        {request?.pending ? tr('正在打开会话…') : tr('AI 会话详情')}
      </button>}
      {(restricted || canCreate || startPending) && <button type="button" className="primary" disabled={startPending} onClick={() => requireFeishu('digest-start', startDigest)}>
        {startPending ? tr('正在提交…') : tr('生成汇总')}
      </button>}
    </div>
    <ReportRetry task={currentGeneration}/>
    <ReportDelivery url={digest?.url}/>
    {(digestDate || generation) && <div className="topic-digest-state" role="status">
      {(digestDate || currentGeneration) && <DigestStatus task={currentGeneration} label={tr("本期任务")} date={digestDate ?? currentGeneration?.date} status={currentStatus}
        retryable={digestRetryable} startIssue={currentGeneration?.startIssue} deliveryIssue={currentGeneration?.deliveryIssue}/>}
      {historicalGeneration && <DigestStatus task={historicalGeneration} label={tr("最近任务")} date={historicalGeneration.date} status={historicalGeneration.status}
        retryable={digestRetryable} startIssue={historicalGeneration.startIssue} deliveryIssue={historicalGeneration.deliveryIssue}/>}
    </div>}
    {saved && <p className="topic-digest-feedback" role="status">{tr("汇总设置已保存。")}</p>}
    {startError && <p className="topic-digest-feedback topic-digest-error" role="alert">{displayError(startError)}</p>}
    {request?.error && <p className="topic-digest-feedback topic-digest-error" role="alert">{displayError(request.error)}</p>}
    {editingRequirements !== null && <TopicDigestModal scope={scope} initialRequirements={editingRequirements} onClose={()=>setEditingRequirements(null)}
      onSaved={requirements=>{setSavedRequirements(requirements);setSaved(true);setEditingRequirements(null);onChanged();}}/>}
  </div>;
}

function TopicDigestModal({scope, initialRequirements, onClose, onSaved}) {
  const [requirements, setRequirements] = useState(initialRequirements);
  const [pending, setPending] = useState(false), [error, setError] = useState('');
  const dialog = useRef(null), requirementsField = useRef(null), inFlight = useRef(false), live = useRef(false);
  const prompt = isEnglish() ? englishPrompt({topicDigest:{requirements}}) : digestPromptForRequirements(requirements);
  const canSave = Boolean(scope && !pending);
  useEffect(() => {
    live.current = true;
    const previous = document.activeElement;
    requirementsField.current?.focus();
    function keyDown(event) {
      if (event.key === 'Escape' && !inFlight.current) onClose();
      const section = dialog.current;
      if (event.key !== 'Tab' || !section) return;
      const focusable = [...section.querySelectorAll('button:not(:disabled), textarea:not(:disabled)')];
      const first = focusable[0], last = focusable.at(-1);
      if (!section.contains(document.activeElement) || document.activeElement === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    }
    document.addEventListener('keydown', keyDown);
    return () => {
      live.current = false;
      document.removeEventListener('keydown', keyDown);
      previous?.focus();
    };
  }, []);

  async function submit(event) {
    event.preventDefault();
    if (inFlight.current || !canSave) return;
    inFlight.current = true;
    setPending(true);
    setError('');
    try {
      const result = await api('/topics/digest/settings', { method:'PUT', body:JSON.stringify({scope,requirements:requirements.trim()}) });
      if (live.current) onSaved(result.requirements);
    } catch (error) {
      if (live.current) setError(error.message);
    } finally {
      inFlight.current = false;
      if (live.current) setPending(false);
    }
  }

  return <div className="industry-modal-backdrop"><section ref={dialog} className="industry-modal topic-digest-modal" role="dialog" aria-modal="true" aria-labelledby="topic-digest-title" aria-describedby="topic-digest-settings-help">
    <header><span>{tr("日报汇总")}</span><button type="button" disabled={pending} aria-label={tr("关闭汇总配置")} onClick={onClose}>×</button></header>
    <h2 id="topic-digest-title">{tr("设置汇总 Prompt")}</h2>
    <p id="topic-digest-settings-help">{tr("用于今后新建的汇总任务。保存不会启动汇总，现有任务重试时仍使用原 Prompt。")}</p>
    <form onSubmit={submit}>
      <label className="industry-field">{tr("其他要求")}<textarea ref={requirementsField} maxLength={2000} disabled={pending} value={requirements}
          onChange={event=>setRequirements(event.target.value)}/>
      </label>
      <label className="industry-field">{tr("汇总 Prompt 预览")}<textarea className="industry-prompt" readOnly value={prompt}/>
      </label>
      {error && <p className="industry-error" role="alert">{displayError(error)}</p>}
      <footer><button type="button" className="secondary" disabled={pending} onClick={onClose}>{tr("取消")}</button>
        <button type="submit" className="primary" disabled={!canSave}>{pending ? tr('保存中…') : tr('保存')}</button>
      </footer>
    </form>
  </section></div>;
}

function TopicCard({task, onToggle, deliveryDate, onOpen, onSelect, onDaily, onDelete}) {
  const {question} = task.topic;
  const dailyReports = task.dailyReports ?? [];
  const totalUrl = task.totalReport?.publication?.url;
  // The API orders daily reports by reporting period, newest first.
  const dailyUrl = dailyReports.find(report => report.publication?.status === 'published' && report.publication.url)?.publication.url;
  // The latest published document may be older than today's local session.
  const today = dailyReports.find(report => !report.remoteOnly && isDailyForDate(report, deliveryDate));
  const shortcuts = [{label: tr('初始总报'), url: totalUrl}, {label: tr('日报'), url: dailyUrl}];

  return <article className="industry-company topic-card-wrap">
    <button type="button" className="topic-card" id={'task-card-'+task.id} aria-label={tr('查看主题：')+question} onClick={onSelect}>
      <span className="company-top"><span className="company-monogram"><Tag size={18} aria-hidden="true"/></span><span className={'task-status '+task.status}>{taskStatus(task)}</span></span>
      <span className="topic-card-title" role="heading" aria-level={2}>{question}</span>
      <span className="topic-card-meta">{totalUrl?tr('已保存主题初始总报'):tr('初始总报待生成')} · {dailyReports.length}{isEnglish() && dailyReports.length === 1 ? ' daily report' : tr(" 份日报")}</span>
      {task.dailyDispatchFailures?.length > 0 && <span className="task-status failed">{task.dailyDispatchFailures.length}{tr(" 期日报启动失败")}</span>}
      {!task.schedule?.enabled&&task.autoDaily?.status==='waiting_root'&&<span className="topic-card-meta">{tr("日报等待首次总报确认目录")}</span>}
      {!task.schedule?.enabled&&task.autoDaily?.status==='pending'&&<span className="topic-card-meta">{tr("正在设置主题日报…")}</span>}
      {!task.schedule?.enabled&&task.autoDaily?.status==='unconfirmed'&&<span className="task-status failed">{tr("日报未确认启用")}</span>}
      {task.schedule?.enabled&&<span className="topic-card-meta">{tr("主题日报 · 每天 ")}{task.schedule.time}{tr("（北京时间）")}</span>}
    </button>
    {task.deletion&&<span className="topic-deletion-note">{tr("删除未完成，请继续核对")}</span>}
    {task.deletion ? <RepairButton area="storage" message={tr("删除主题未完成")}/> :
      <RepairButton area="topic" task={task} message={task.error || tr('主题调研未完成')}/>}
    <TrackingCheckbox checked={Boolean(task.schedule?.enabled || task.autoDaily?.status==='waiting_root')}
      disabled={!onToggle || Boolean(task.deletion) || task.autoDaily?.status==='pending'}
      onChange={enabled=>onToggle(task,enabled)}/>
    <footer className="topic-card-footer">
      {shortcuts.map(({label,url}) => url
        ? <a key={label} className="topic-report-shortcut" href={url} target="_blank" rel="noreferrer"
            aria-label={question+' · '+(label===tr('日报')?tr('打开最新日报'):tr('打开初始总报'))}>
            {label}<ArrowUpRight size={14} aria-hidden="true"/>
          </a>
        : <span key={label} className="topic-report-unavailable">{tr("暂无")}{label}</span>)}
      {today && <button type="button" className="topic-report-shortcut" aria-label={question+tr(' · 当日 AI 会话')}
        disabled={Boolean(task.deletion)} onClick={() => onOpen(today)}>{tr("当日 AI 会话")}</button>}
      <div className="topic-management">
        <button type="button" className="topic-daily-settings" aria-haspopup="dialog"
          aria-label={tr('设置日报：')+question} disabled={Boolean(task.deletion)} onClick={()=>onDaily(task)}>{tr("设置日报")}</button>
        <button type="button" className="topic-delete" aria-label={tr('删除主题：')+question} title={task.deletion?tr('继续核对删除'):tr('删除主题')} onClick={onDelete}>
          <Trash2 size={15} aria-hidden="true"/>
        </button>
      </div>
    </footer>
  </article>;
}
function DailyDispatchFailure({failure,pending,onRetry}) {
  const plannedTime = new Intl.DateTimeFormat(dateLocale(),{
    timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit',hourCycle:'h23',
  }).format(new Date(failure.scheduledFor));
  return <article className="industry-company topic-report-card">
    <div className="company-top"><span className="company-monogram">{tr("日")}</span><span className="task-status failed">{tr("启动失败")}</span></div>
    <h3>{failure.date} {plannedTime}{tr("（北京时间）")}</h3>
    <p>{failure.window}</p>
    <p role="alert">{displayError(failure.error)}</p>
    <footer><button type="button" disabled={pending} onClick={onRetry}>{tr("重试本期")}</button></footer>
  </article>;
}
function TopicReportCard({task:t,title,daily,onOpen,onRetry,onFixNotification,onUpdated}){
 return <article className="industry-company topic-report-card" id={'task-card-'+t.id+(daily?'-daily':'')} tabIndex={-1}><div className="company-top"><span className="company-monogram">{daily?tr('日'):tr('总')}</span><span className={'task-status '+t.status}>{taskStatus(t)}</span></div><h3>{title}</h3>{t.publication?.url&&<a className="company-title" href={t.publication.url} target="_blank" rel="noreferrer">{daily?tr('打开主题日报'):tr('打开初始总报')} ↗</a>}{!t.error && ['failed','interrupted'].includes(t.status) && <RepairButton area="topic" task={t} hasRetry message={daily?tr('主题日报未完成'):tr('主题初始总报未完成')}/>}{t.error&&<p role="alert">{displayError(t.error)}<RepairButton area="topic" task={t} hasRetry/></p>}{t.publication?.noUpdates&&<p>{tr("本日无更新")}</p>}<ReportRetry task={t}/><ReportDelivery url={t.publication?.url} notification={t.notification}/>{t.notification?.status==='failed'&&<div role="alert">{displayError(t.notification.error)}<NotificationRetry task={t} base="topics" onRepair={onFixNotification} onUpdated={onUpdated}/></div>}<footer><button disabled={t.remoteOnly||!t.nativeSessionId} onClick={()=>onOpen(t)}>{tr("AI 会话详情 ↗")}</button>{['failed','interrupted'].includes(t.status)&&<button onClick={()=>onRetry(t)}>{retryLabel(t)}</button>}</footer></article>;
}
const startStages = () => ({
  queued:tr('等待上一项提交完成…'), checking:tr('正在核对本地专题…'), authorizing:tr('正在核验飞书账号…'),
  directory:tr('正在定位飞书目录…'), matching:tr('正在检查同名专题…'), creating:tr('正在创建调研任务…'),
});
function TopicModal({task,scheduled=false,scope,onClose,onSaved}){
 const [stage,setStage]=useState(null);
 const [prefs,setPrefs]=useState(null),[savedPlan,setSavedPlan]=useState(null);
 const [question,setQuestion]=useState(task?.topic.question??''),[sources,setSources]=useState(task?.topic.sources??[DEFAULT_RESEARCH_SOURCE]);
 const [requirements,setRequirements]=useState(task?.topic.requirements??'');
 const [time,setTime]=useState(DEFAULT_TOPIC_DAILY_TIME),[range,setRange]=useState(wholeDayTopicRange),[busy,setBusy]=useState(null),[error,setError]=useState('');
 const lock=useRef(false),id=useRef(crypto.randomUUID()),dialog=useRef(null),live=useRef(false);
 const drive=useDriveCheck(scheduled?null:'topic',id,setError);
 useEffect(()=>{
   if (busy!=='save' || scheduled) return;
   const controller=new AbortController();
   let timer;
   async function poll(){
     try {
       const result=await api('/topic-starts/'+id.current,{signal:controller.signal});
       if(!controller.signal.aborted && startStages()[result.stage]) setStage(result.stage);
     } catch { /* The POST remains authoritative. */ }
     if(!controller.signal.aborted) timer=setTimeout(poll,500);
   }
   timer=setTimeout(poll,250);
   return ()=>{clearTimeout(timer);controller.abort();};
 },[busy,scheduled]);
 const schedulePath=scheduled?'/topics/'+task.topic.topicId+'/schedule':null;
 useEffect(()=>{
   let loading=true;
   live.current=true;
   Promise.all([api('/industry/preference-options'),scheduled?api(schedulePath):null]).then(([p,plan])=>{
     if(!loading)return;
     setPrefs(p);
     if(plan?.research){
       setQuestion(plan.research.question);
       setSources(plan.research.sources);
       setRequirements(plan.research.requirements);
     }else if(!task?.topic.sources?.length){
       setSources(p.sources.includes(DEFAULT_RESEARCH_SOURCE)?[DEFAULT_RESEARCH_SOURCE]:[]);
     }
     if(plan){setTime(plan.time);setRange(plan.range??wholeDayTopicRange(plan.lookbackDays));setSavedPlan(plan);}
   }).catch(e=>{if(loading)setError(e.message);});
   const previous=document.activeElement;
   dialog.current?.querySelector('button')?.focus();
   const key=e=>{
     if(document.querySelector('dialog[open]'))return;
     if(e.key==='Escape'&&!lock.current)onClose();
     if(e.key!=='Tab'||!dialog.current)return;
     const els=[...dialog.current.querySelectorAll('button:not(:disabled),input:not(:disabled),textarea:not(:disabled)')];
     const first=els[0],last=els.at(-1);
     if(e.shiftKey&&document.activeElement===first){e.preventDefault();last?.focus();}
     else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first?.focus();}
   };
   document.addEventListener('keydown',key);
   return()=>{loading=false;live.current=false;document.removeEventListener('keydown',key);previous?.focus();};
 },[]);
 const research={question,sources,requirements};
 const englishReport = scheduled && savedPlan?.research ? savedPlan.reportLanguage === 'en' : isEnglish();
 const rangePreview = scheduled && !topicRangeError(range,time) ? topicRangePreview(range, englishReport) : undefined;
 const generated = englishReport ? englishPrompt({topic:{...research, ...(scheduled && {window:{display:rangePreview ?? '[reporting period]'}})}}) : scheduled ? topicDailyPrompt(research,rangePreview) : topicPrompt(research);
 const available=savedPlan?.available;
 const awaitingPlan=scheduled && task?.autoDaily?.status==='waiting_root' && !savedPlan?.enabled;
 const canSubmit=!busy&&prefs&&sources.length&&(!scheduled||available);
 async function changeSource(value, method){
   try{
     const saved=await api('/industry/preference-options/sources',{method,body:JSON.stringify({name:value})});
     if(!live.current)return false;
     setPrefs(saved);
     setSources(old=>method==='POST'?[...new Set([...old,value])]:old.filter(source=>source!==value));
     return true;
   }catch(e){if(live.current)setError(e.message);return false;}
 }
 async function mutate(action,request){
   lock.current=true;setBusy(action);setError('');
   try{
     const result=await request();
     if(live.current)onSaved(result);
   }catch(e){if(live.current)setError(e);}
   finally{lock.current=false;if(live.current)setBusy(null);}
 }
 function submit(e){
   e.preventDefault();
   if(lock.current||!canSubmit)return;
   const code=validateTopic({...research,prompt:generated});
   if (code) {
     setError(tr(topicProblem(code).message));
     if (!scheduled) void api('/topic-validation',{method:'POST',body:JSON.stringify({code})}).catch(()=>{});
     return;
   }
   const windowError=scheduled?topicRangeError(range,time):'';
   if(windowError){setError(windowError);return;}
   if(!drive.check(error))return;
   setStage(null);
   return mutate('save',()=>api(schedulePath??'/topics',{
     method:scheduled?'PUT':'POST',headers:{'Idempotency-Key':id.current,...drive.headers,...(!scheduled?{'X-Research-Start':'workbench'}:{}),...(!scheduled&&!task?{'X-Start-Topic-Daily':'true',Prefer:'respond-async'}:{})},
     body:JSON.stringify(scheduled?{time,range,enabled:true,research}:task?{...research,topicId:task.topic.topicId}:research),
   }));
 }
 function stop(){
   if(lock.current||!scope||(!awaitingPlan&&(!savedPlan?.enabled||!available)))return;
   return mutate('stop',()=>api(schedulePath+'?'+new URLSearchParams({scope}),{method:'DELETE'}));
 }
 return <div className="industry-modal-backdrop">
   <section ref={dialog} className="industry-modal" role="dialog" aria-modal="true" aria-labelledby="topic-modal-title">
     <header><span>{tr("主题追踪")}</span><button disabled={Boolean(busy)} aria-label={tr("关闭主题配置")} onClick={onClose}>×</button></header>
     <h2 id="topic-modal-title">{scheduled?tr('设置主题追踪日报'):task?tr('生成主题初始总报'):tr('启动主题追踪')}</h2>
     <p>{tr("报告内容围绕调研方向与其他要求展开。超过 ")}{RESEARCH_TIMEOUT_MINUTES}{tr(" 分钟未完成标记失败，保留已完成内容。")}</p>
      {!scheduled&&!task&&<p>{tr("新主题默认开启每天 ")}{DEFAULT_TOPIC_DAILY_TIME}{tr("（北京时间）的日报，已有主题的设置不变。")}</p>}
     <form onSubmit={submit}>
       <fieldset disabled={Boolean(busy)||!prefs} className="industry-form-fields">
         <label className="industry-field">{tr("调研方向")}<textarea aria-label={tr("调研方向")} placeholder={tr("如：最新大模型发布、最新 AI 行业政策")} required maxLength={200} value={question} onChange={e=>setQuestion(e.target.value)}/></label>
         {prefs&&<ChoiceGroup title={tr("数据源")} values={prefs.sources} legacy={savedPlan?.research?.sources??task?.topic.sources??[]} selected={sources} onChange={setSources} onAdd={value=>changeSource(value,'POST')} onRemove={value=>changeSource(value,'DELETE')}/>}
         <label className="industry-field">{tr("其他要求")}<textarea aria-label={tr("其他要求")} placeholder={tr("如：用表格呈现参数量、榜单排名和发布日期")} maxLength={2000} value={requirements} onChange={e=>setRequirements(e.target.value)}/></label>
         {scheduled&&<>
           <label className="industry-field">{tr("发送时间（北京时间）")}<input type="time" required value={time} onChange={e=>setTime(e.target.value)}/></label>
           <TopicRangeFields range={range} onChange={setRange}/>
           {savedPlan&&!available&&<p role="alert">{tr("当前宿主未启用官方 Schedule 服务，请启用后设置主题日报。")}<RepairButton area="workbench"/></p>}
         </>}
         <label className="industry-field">{tr("任务 Prompt（预览）")}<textarea className="industry-prompt" readOnly value={generated}/></label>
       </fieldset>
       <SubmissionError error={error} drive={drive} clear={()=>setError('')}/>
       {savedPlan?.enabled&&<p>{tr("关闭每日追踪仅停止后续自动日报，保留已保存的配置、报告和进行中的任务。")}</p>}
       <footer>
         <span>{sources.length}{isEnglish() && sources.length === 1 ? ' source' : tr(" 个数据源")}</span>
         {awaitingPlan&&<button type="button" className="secondary" disabled={Boolean(busy)||!scope} onClick={stop}>{tr("取消自动开启日报")}</button>}
         {savedPlan?.enabled&&<button type="button" className="secondary" disabled={Boolean(busy)||!scope||!available} onClick={stop}>{busy==='stop'?tr('关闭中…'):tr('关闭每日追踪')}</button>}
         <button type="submit" className="primary" disabled={!canSubmit}>{busy==='save'?<span role="status">{scheduled?tr('正在保存日报设置…'):startStages()[stage]??tr('正在提交调研…')}</span>:scheduled?tr('完成'):tr('启动')}</button>
       </footer>
     </form>
   </section>
 </div>;
}

function topicRangePreview({startDaysAgo,startTime,endDaysAgo,endTime}, english) {
 const day = days => english
   ? days === 0 ? 'delivery day' : days + (days === 1 ? ' day' : ' days') + ' before delivery'
   : days === 0 ? '发送当天' : '发送日前 ' + days + ' 天';
 const start = day(startDaysAgo) + ' ' + startTime, end = day(endDaysAgo) + ' ' + endTime;
 return english ? start + ' to ' + end + ' (Beijing time, end excluded)' : start + ' 至 ' + end + '（北京时间，结束时间不含）';
}

function TopicRangeFields({range,onChange}){
  const change = (field,value) => onChange({...range,[field]:value});
  return <fieldset className="topic-range-fields">
    <legend>{tr("调研时间范围（北京时间）")}</legend>
    <p className="card-meta">{tr("日期以发送日为基准，0 天表示发送当天。结束时间不计入调研范围。")}</p>
    <div className="topic-range-inputs">
      <label className="industry-field">{tr("开始日期（发送日前几天）")}<input type="number" min="0" step="1" required value={range.startDaysAgo}
          onChange={e=>change('startDaysAgo',e.target.value===''?'':e.target.valueAsNumber)}/>
      </label>
      <label className="industry-field">{tr("开始时间")}<input type="time" step="60" required value={range.startTime} onChange={e=>change('startTime',e.target.value)}/>
      </label>
      <label className="industry-field">{tr("结束日期（发送日前几天）")}<input type="number" min="0" step="1" required value={range.endDaysAgo}
          onChange={e=>change('endDaysAgo',e.target.value===''?'':e.target.valueAsNumber)}/>
      </label>
      <label className="industry-field">{tr("结束时间")}<input type="time" step="60" required value={range.endTime} onChange={e=>change('endTime',e.target.value)}/>
      </label>
    </div>
    <p className="card-meta">{tr("每次执行时按当天的发送日期计算调研时间范围。")}</p>
  </fieldset>;
}

function TopicDeleteModal({task,scope,onClose,onDeleted,onRebind}){
 const [plan,setPlan]=useState(null),[busy,setBusy]=useState(false),[loading,setLoading]=useState(true),[error,setError]=useState(''),[message,setMessage]=useState(''),[needsAuthorization,setNeedsAuthorization]=useState(false);
 const dialog=useRef(null),locked=useRef(false),live=useRef(true);
 async function read(){setLoading(true);setError('');setNeedsAuthorization(false);try{const p=await api('/topics/'+task.topic.topicId+'/deletion?scope='+encodeURIComponent(scope));if(live.current)setPlan(p);}catch(e){if(live.current){setError(e.message);setNeedsAuthorization(e.code==='FEISHU_DELETE_SCOPE_REQUIRED');}}finally{if(live.current)setLoading(false);}}
 useEffect(()=>{live.current=true;read();const previous=document.activeElement;dialog.current?.querySelector('button')?.focus();const key=e=>{if(e.key==='Escape'&&!locked.current)onClose();if(e.key==='Tab'){const els=[...dialog.current.querySelectorAll('button:not(:disabled)')],first=els[0],last=els.at(-1);if(e.shiftKey&&document.activeElement===first){e.preventDefault();last?.focus();}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first?.focus();}}};document.addEventListener('keydown',key);return()=>{live.current=false;document.removeEventListener('keydown',key);previous?.focus();};},[]);
 async function remove(){if(locked.current||!plan)return;locked.current=true;setBusy(true);setError('');setMessage('');try{
   const result=await api('/topics/'+task.topic.topicId,{method:'DELETE',body:JSON.stringify({scope:plan.scope,confirmation:plan.confirmation,confirmed:true})});
   if(result.status==='deleted'){await onDeleted();return;}
   if(live.current){setMessage(result.message??tr('飞书正在处理删除，请稍后继续核对。'));setPlan({...plan,status:'pending'});}
 }catch(e){if(live.current){setError(e.message);setNeedsAuthorization(e.code==='FEISHU_DELETE_SCOPE_REQUIRED');setPlan(null);}}finally{locked.current=false;if(live.current)setBusy(false);}}
 return <div className="industry-modal-backdrop"><section ref={dialog} className="industry-modal topic-delete-modal" role="dialog" aria-modal="true" aria-labelledby="topic-delete-title"><header><span>{tr("主题管理")}</span><button aria-label={tr("关闭删除确认")} disabled={busy} onClick={onClose}>×</button></header><h2 id="topic-delete-title">{tr("删除主题？")}</h2><p className="topic-delete-name">{task.topic.question}</p><p>{tr("将停止该主题的日报，并将核对后的主题内容移入飞书回收站。若有独立主题目录，目录及其中所有内容一并移入。")}</p>{loading?<p role="status">{tr("正在核对删除范围…")}</p>:plan&&<p className="topic-delete-summary">{tr("已保存初始总报 ")}{plan.totalCount}{tr(" 份 · 日报 ")}{plan.dailyCount}{tr(" 份")}{plan.fromCache && <><br/>{tr("以上为上次同步结果，确认后将重新核对。")}</>}</p>}{message&&<p role="status">{message}</p>}{error&&<p role="alert" className="industry-error">{displayError(error)}</p>}<footer><button type="button" className="secondary" disabled={busy} onClick={onClose}>{tr("取消")}</button><div>{needsAuthorization&&<button type="button" className="secondary" disabled={busy} onClick={onRebind}>{tr("补充删除授权")}</button>}{error&&!needsAuthorization&&<button type="button" className="secondary" disabled={busy||loading} onClick={read}>{tr("重新核对")}</button>}<button type="button" className="topic-confirm-delete" disabled={busy||loading||!plan} onClick={remove}>{busy?tr('处理中…'):plan?.status==='pending'?tr('继续核对'):tr('确认删除')}</button></div></footer></section></div>;
}
