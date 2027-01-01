import { displayError, tr } from './locale.mjs';
import { RepairButton } from './RepairButton.jsx';
import { FeishuConnection } from './ChatConnection.jsx';
import React, { useEffect, useRef, useState } from 'react';
import { botPolicyTitle, botPolicyAdvice, policyCode, policyTitle, policyAdvice, policyMessage } from '../server/feishu-policy.mjs';
import { Library, X } from 'lucide-react';
import { newConnectionTrace, connectionEvent, tracedConnectionRequest } from './connection-trace.mjs';
import { DiagnosticsToggle } from './FeishuDiagnostics.jsx';
import { LarkCliSetup } from './LarkCliSetup.jsx';

export function canRebind(code) {
  return code === 'APP_MISMATCH_OR_MISSING' || code === policyCode || code === 'AUTH_EXPIRED';
}

function PolicyAlert({bot=false}) {
  if (bot) return <div className="form-error binding-policy-error" role="alert"><strong>{tr(botPolicyTitle)}</strong>{tr(botPolicyAdvice)}<RepairButton area="feishu"/></div>;
  return <div className="form-error binding-policy-error" role="alert"><strong>{policyTitle}</strong>{policyAdvice}<RepairButton area="feishu"/></div>;
}

function useExpiredAuthorization(state, error) {
  const expires = Date.parse(state?.expiresAt);
  const [invalid,setInvalid]=useState(null);
  useEffect(()=>{
    if (!state?.flowId) return;
    if (error?.code==='FEISHU_FLOW_STALE' || expires<=Date.now()) {
      setInvalid(state);
      return;
    }
    if (!Number.isFinite(expires)) return;
    const timer=setTimeout(()=>setInvalid(state), expires-Date.now()+1);
    return ()=>clearTimeout(timer);
  },[state,error,expires]);
  return Boolean(state?.flowId) && (state===invalid || error?.code==='FEISHU_FLOW_STALE' || expires<=Date.now());
}

function ExpiredAuthorization() {
  return <p role="status">{tr("当前二维码已失效，请重新获取个人授权二维码。")}</p>;
}

function accessDenied(error) {
  return error?.code==='FEISHU_APP_ACCESS_DENIED';
}

function ConfirmAuthorization({ busy, error, onConfirm }) {
  const retry = ['FEISHU_CONFIRM_TIMEOUT','FEISHU_CONFIRM_PENDING','FEISHU_CONFIRM_RECHECK'].includes(error?.code);
  return <>{busy && <span role="status">{tr("正在核验，请稍候…")}</span>}
    <button className="primary" disabled={busy} onClick={onConfirm}>{retry ? tr('再次确认授权') : accessDenied(error) ? tr('已开通权限，再次确认') : tr('我已授权')}</button>
  </>;
}

// Adapter for the manual device-flow API in release@59371f1.
export function ReleaseFeishuBinding({ onClose, onBound, onStatus, onRepaired, repair, initialAction, onLocateTask, onOpenTask }) {
  const [state, setState] = useState(null), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const [registrationAction, setRegistrationAction] = useState(repair ? 'repair' : initialAction);
  const [privateRepairSubmitted, setPrivateRepairSubmitted] = useState(false);
  const lock = useRef(false), revision = useRef(0);
  const trace = useRef(null);
  if (!trace.current) trace.current = newConnectionTrace(repair?'repair':initialAction==='initial'?'bind':initialAction??'inspect');
  const api = (path,body,method='POST') => tracedConnectionRequest(path,body,method,trace.current);
  function openRegistration(action) {
    trace.current = newConnectionTrace(action === 'repair-private-chat' ? 'repair' : action);
    connectionEvent(trace.current, 'clicked', 'registration', { status: 'started' });
    setPrivateRepairSubmitted(false);
    setRegistrationAction(action);
  }
  useEffect(() => {
    connectionEvent(trace.current,'clicked','binding',{status:'started'});
    const failed=()=>connectionEvent(trace.current,'script_error','frontend',{status:'failed'});
    window.addEventListener('error',failed);window.addEventListener('unhandledrejection',failed);
    return()=>{window.removeEventListener('error',failed);window.removeEventListener('unhandledrejection',failed);};
  },[]);
  useEffect(()=>{if(state)connectionEvent(trace.current,'rendered','ui_sync',{...state,status:state.bound?'bound':state.flowId?'waiting':'unbound'});},[state?.bound,state?.flowId,state?.appId]);
  useEffect(() => {
    let live = true;
    api('/feishu-binding').then(value => { if (live && revision.current === 0) { setState(value); onStatus?.(value); } }).catch(e => { if (live) setError(e); });
    return () => { live = false; };
  }, []);
  async function authorize(complete = false) {
    if (lock.current) return;
    revision.current++; lock.current = true; setBusy(true); setError('');
    try {
      const value = await api(complete ? '/feishu-binding/complete' : '/feishu-binding', complete ? { flowId: state.flowId } : { rebind: true });
      connectionEvent(trace.current,'response','binding',{...value,status:value.bound?'bound':'waiting'});
      setState(value); onStatus?.(value);
      if (value.bound && onRepaired) await onRepaired(value);
    } catch (e) { setError(e); }
    finally { lock.current = false; setBusy(false); }
  }
  const expired = useExpiredAuthorization(state,error);
  const repairingPrivateChat = registrationAction === 'repair-private-chat';
  if (registrationAction) return <Registration action={registrationAction} onLocateTask={onLocateTask} onOpenTask={onOpenTask} trace={trace.current}
    repairBot={Boolean(repair) && !repairingPrivateChat} repairPrivateReports={repairingPrivateChat}
    onClose={() => setRegistrationAction(undefined)} onSaved={async application => {
      setRegistrationAction(undefined);
      if (repairingPrivateChat) setPrivateRepairSubmitted(true);
      else if (repair) { const value = await api('/feishu-binding'); setState(value); onStatus?.(value); if (value.bound && onRepaired) await onRepaired(value); }
      else { setState({ appId: application.appId }); await authorize(); }
    }}/>;
  if ((error || state)?.policySource==='bot') return <Dialog title={tr('绑定飞书')} onClose={onClose} busy={busy}>
    <PolicyAlert bot/>
    {state?.canAuthorizePersonal && <button className="primary" disabled={busy} onClick={()=>authorize()}>{tr('继续个人授权')}</button>}
    <div className="modal-footer">
      <button className="secondary" disabled={busy} onClick={()=>openRegistration('replace')}>{tr('更换应用')}</button>
      <button className="primary" disabled={busy} onClick={async()=>{
        setBusy(true);
        try {
          const value=await api('/feishu-binding');
          setError(''); setState(value); onStatus?.(value);
        } catch(e) { setError(e); } finally { setBusy(false); }
      }}>{tr("重新检查绑定")}</button>
    </div>
  </Dialog>;
  if (state?.code === policyCode || error?.code === policyCode) return <Dialog title={tr("绑定飞书")} onClose={onClose} busy={busy}>
    <PolicyAlert/>
    <p>{tr('重复扫码无法解除账号限制。请切换到可用的飞书账号后重新绑定。')}</p>
    <div className="modal-footer"><button className="primary" disabled={busy} onClick={() => openRegistration('rebind')}>{tr("切换账号重新绑定")}</button></div>
  </Dialog>;
  return <Dialog title={state?.bound ? tr('飞书绑定') : tr('绑定飞书')} onClose={onClose} busy={busy}>
    {!state?.bound && <p className="modal-intro">{tr("先扫码选择或创建飞书应用，再完成个人文档授权。")}</p>}
    <section className="binding-application" aria-label={tr("授权应用")}><div><strong>{tr("当前应用")}</strong><p>{state?.appName || state?.appId || tr('尚未绑定应用')}</p>{state?.appName && state?.appId && <small>{state.appId}</small>}</div><button className="secondary" disabled={busy || !state} onClick={() => openRegistration('replace')}>{tr("更换飞书应用")}</button></section>
    {state?.bound ? <p role="status">{tr("已绑定：")}{state.userName || tr('当前账号')} - {state.appName || state.appId || tr('飞书应用')}</p> : expired ? <ExpiredAuthorization/> : state?.authorizationUrl ? <PersonalQr state={state} trace={trace.current}/> : <p>{displayError(state?.error ?? tr('正在检查飞书授权…'))}</p>}
    {state?.bound && state.canRepairPrivateChat && <FeishuConnection key={state.appId}
      disconnected={state.privateChatDisconnected} missing={state.privateChatPermissionMissing && !privateRepairSubmitted}/>}
    {state?.canRepairPrivateChat && state.privateChatPermissionMissing && !privateRepairSubmitted && <section className="binding-application" aria-label={tr("Agent 私聊")}><div><strong>{tr("Agent 私聊")}</strong><p>{tr("当前应用缺少单聊消息接收权限，请扫码补充授权。")}</p></div><button className="secondary" disabled={busy} onClick={() => openRegistration('repair-private-chat')}>{tr("补充私聊权限")}</button></section>}
    {privateRepairSubmitted && <p role="status">{tr("已提交私聊权限更新。如飞书要求发布，发布后再私聊机器人。")}</p>}
    {error && <BindingError error={error} cliHelp={state?.available !== false} onLocateTask={onLocateTask} onOpenTask={onOpenTask}/>}
    {(error || state?.available === false) && <DiagnosticsToggle/>}
    {['LARK_CLI_NOT_FOUND','LARK_CLI_INCOMPATIBLE'].includes(state?.code) && <LarkCliSetup onReady={async () => { const value = await api('/feishu-binding'); setState(value); onStatus?.(value); }}/>}
    <div className="modal-footer"><span>{tr("个人身份 · 报告仅存飞书")}</span>{state?.bound ? <><button className="secondary" disabled={busy} onClick={() => openRegistration('rebind')}>{tr("重新绑定飞书")}</button><button className="primary" disabled={busy} onClick={() => onBound(state)}>{tr("完成")}</button></> : <><button className="primary" disabled={busy || !state} onClick={() => state?.appId ? authorize() : openRegistration('bind')}>{accessDenied(error) ? tr('换有权限的账号扫码') : state?.appId ? tr('重新获取个人授权二维码') : tr('扫码登录并选择应用')}</button>{state?.flowId && !expired && <ConfirmAuthorization busy={busy} error={error} onConfirm={() => authorize(true)}/>}</>}</div>
  </Dialog>;
}

// On-demand authorization shares the registration UI and manual device-code confirmation with
// the explicit rebind dialog, but never requests a forced rebind on entry.
export function OnDemandBinding({ binding, registration, onBound, onRetry, onClose }) {
  const resumeRegistration = registration && registration.status !== 'completed' &&
    (registration.status !== 'idle' || !binding.appId);
  const [step, setStep] = useState(canRebind(binding.code) ? 'mismatch' : resumeRegistration ? 'registration' : 'personal');
  const [registrationState, setRegistrationState] = useState(registration);
  const [state, setState] = useState(binding), [error, setError] = useState(null), [busy, setBusy] = useState(false);
  const expired = useExpiredAuthorization(state,error);
  const [trace] = useState(() => newConnectionTrace('bind'));
  const lock = useRef(false), live = useRef(true);
  const api = (path, body) => tracedConnectionRequest(path, body, 'POST', trace);
  async function checkBeforeChange({ allowRebind = false } = {}) {
    const current = await api('/feishu-binding');
    if (!live.current) return false;
    if (current.bound === true) { onBound(current); return false; }
    const canReplace = allowRebind && canRebind(current.code);
    if (current.bound !== false || (current.available === false && !canReplace)) throw Object.assign(new Error(current.error ?? tr('无法确认飞书绑定状态')), { code: current.code,policySource:current.policySource });
    return true;
  }
  async function personal(action = 'resume') {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError(null);
    try {
      if (action === 'refresh' && !await checkBeforeChange()) return;
      const next = action === 'complete' ? await api('/feishu-binding/complete', { flowId: state.flowId }) : await api('/feishu-binding', action === 'refresh' || action === 'continue' ? { rebind: true } : {});
      if (!live.current) return;
      if (next.bound === true) { onBound(next); return; }
      if (!next.flowId || !next.authorizationUrl) throw new Error(next.error ?? tr('未能获取个人授权二维码，请重试'));
      setState(next); setStep('personal');
    } catch (e) {
      if (live.current) {
        if (e.code === policyCode) setStep('mismatch');
        setError(e);
      }
    }
    finally { lock.current = false; if (live.current) setBusy(false); }
  }
  useEffect(() => {
    live.current = true;
    if (step === 'personal' && !(state.flowId && state.authorizationUrl)) void personal();
    return () => { live.current = false; };
  }, [step]);
  async function replaceApplication() {
    if (lock.current) return;
    lock.current = true; setBusy(true);
    try {
      if (!policyBlocked && !await checkBeforeChange({ allowRebind: true })) return;
      setError(null);
      setRegistrationState(null); setStep('registration');
    } catch (e) { if (live.current) setError(e); }
    finally { lock.current = false; if (live.current) setBusy(false); }
  }
  if (step === 'registration') return <Registration trace={trace} onClose={onClose} initialState={registrationState} onSaved={application => {
    setState({ appId: application.appId }); setStep('personal');
  }} onRetry={onRetry} beforeRefresh={() => checkBeforeChange({ allowRebind: true })}/>;
  const botRestricted=(error || binding)?.policySource==='bot';
  const policyBlocked = !botRestricted && (binding.code === policyCode || error?.code === policyCode);
  if (step === 'mismatch') return <Dialog title={tr("需要确认飞书应用")} onClose={onClose}>
    {error ? <BindingError error={error}/> : binding.code === policyCode ? <PolicyAlert bot={botRestricted}/> :
      <p role="alert">{displayError(binding.error || tr('当前应用配置与绑定记录不一致。'))}<RepairButton area="feishu"/></p>}
    {!botRestricted && !policyBlocked && binding.code!=='AUTH_EXPIRED' && <p className="modal-intro">{tr("修复当前应用配置后重新检查，或选择更换应用并重新扫码。工作台不会自动切换应用。")}</p>}
    {policyBlocked && <p>{tr('重复扫码无法解除账号限制。请切换到可用的飞书账号后重新绑定。')}</p>}
    {botRestricted && binding.canAuthorizePersonal && <button className="primary" disabled={busy} onClick={()=>personal('continue')}>{tr('继续个人授权')}</button>}
    <div className="modal-footer">{!policyBlocked && <button className="secondary" disabled={busy} onClick={onRetry}>{tr("重新检查绑定")}</button>}<button className="primary" disabled={busy} onClick={replaceApplication}>{policyBlocked ? tr('切换账号重新绑定') : binding.code==='AUTH_EXPIRED' ? tr('重新绑定飞书') : tr('更换应用')}</button></div>
  </Dialog>;
  return <Dialog title={tr("完成个人文档授权")} onClose={onClose}>
    <p className="modal-intro">{tr("使用同一飞书账号扫码，授权访问文档和云盘。完成后继续刚才的操作。")}</p>
    <section className="binding-application"><div><strong>{tr("当前应用")}</strong><p>{state.appName || state.appId || tr('已选择的飞书应用')}</p></div><button className="secondary" disabled={busy} onClick={replaceApplication}>{tr("更换应用")}</button></section>
    {expired ? <ExpiredAuthorization/> : state.authorizationUrl ? <PersonalQr state={state} trace={trace}/> : busy && <p role="status">{tr("正在生成个人授权二维码…")}</p>}
    {error && !expired && <><BindingError error={error}/><DiagnosticsToggle/></>}
    <div className="modal-footer"><button className="secondary" disabled={busy} onClick={onRetry}>{tr("重新检查绑定")}</button>
      <button className="secondary" disabled={busy} onClick={() => personal(state.flowId ? 'refresh' : 'resume')}>{accessDenied(error)?tr('换有权限的账号扫码'):tr("重新获取个人授权二维码")}</button>
      {state.flowId && !expired && <ConfirmAuthorization busy={busy} error={error} onConfirm={() => personal('complete')}/>}</div>
  </Dialog>;
}

function PersonalQr({ state, trace }) {
  return <div className="binding-qr"><a className="doc-link" href={state.authorizationUrl} target="_blank" rel="noreferrer">{tr("打开飞书授权页")}</a><QrImage phase="binding" state={state} trace={trace} alt={tr("绑定飞书授权二维码")}/><p>{tr("扫码完成个人授权后，点击“我已授权”检查结果。")}</p></div>;
}

function QrImage({ phase, state, trace, alt }) {
  const [failed, setFailed] = useState(null), [attempt, setAttempt] = useState(0);
  const url = `/api/feishu-${phase}/qr/${state.flowId}${attempt ? '?retry=' + attempt : ''}`;
  return <><img src={url} alt={alt} onError={() => { setFailed(url); connectionEvent(trace, 'qr_error', phase, { status: 'failed' }); }}/>
    {failed === url && <div role="alert">{tr("二维码未能加载。")}<button className="secondary" onClick={() => setAttempt(n => n + 1)}>{tr("重试加载二维码")}</button><RepairButton area="feishu"/></div>}</>;
}

function Registration({ action, onClose, onSaved, trace, repairBot = false, repairPrivateReports = false, onLocateTask, onOpenTask, initialState, onRetry, beforeRefresh }) {
  const [state, setState] = useState(initialState), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const lock = useRef(false), done = useRef(false), live = useRef(true);
  const lastStatus = useRef(initialState?.status), revision = useRef(0);
  const api=(path,body,method='POST')=>tracedConnectionRequest(path,body,method,trace);
  async function receive(value) {
    if (!live.current) return;
    setState(value); setError('');
    if(lastStatus.current!==value.status){lastStatus.current=value.status;connectionEvent(trace,'response','registration',{...value,status:value.status==='awaiting_scan'?'waiting':value.status});}
    if (value.status === 'completed' && !done.current) { done.current = true; await onSaved(value); }
  }
  async function start(refresh = false) {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError('');
    revision.current++;
    lastStatus.current = null; // A failed POST must not be erased by an idle poll.
    if(refresh)trace.attempt++;
    connectionEvent(trace,'clicked','registration',{status:'started'});
    try {
      if (refresh && beforeRefresh && !await beforeRefresh()) return;
      await receive(await api('/feishu-registration', { refresh,
        ...(repairPrivateReports ? { repairPrivateReports: true } : repairBot ? { repairBot: true } : {}),
      }));
    }
    catch (e) { if (live.current) setError(e); }
    finally { lock.current = false; if (live.current) setBusy(false); }
  }
  async function close() {
    if (lock.current) return;
    lock.current = true; revision.current++; setBusy(true);
    try { await api('/feishu-registration', {}, 'DELETE'); connectionEvent(trace,'response','registration',{status:'cancelled'}); onClose(); }
    catch (e) { setError(e); }
    finally { lock.current = false; setBusy(false); }
  }
  useEffect(() => {
    live.current = true;
    if (!initialState || initialState.status === 'idle') void start();
    let polling = false;
    const timer = setInterval(async () => {
      if (polling || lock.current || done.current || !['initializing', 'awaiting_scan', 'saving'].includes(lastStatus.current)) return;
      polling = true;
      const version = revision.current;
      try { const next = await api('/feishu-registration'); if (version === revision.current) await receive(next); }
      catch (e) { if (live.current && version === revision.current) setError(e); }
      finally { polling = false; }
    }, 1000);
    return () => { live.current = false; clearInterval(timer); };
  }, []);
  const credentialsBlocked=!error && state?.failureCode===policyCode && state.failureStep==='credential_storage';
  const restricted=error?.code===policyCode || state?.failureCode===policyCode || state?.error===policyMessage;
  return <Dialog title={repairPrivateReports ? tr('补充 Agent 私聊权限') : repairBot ? tr('确认应用权限更新') : tr('扫码登录并绑定应用')} onClose={close} busy={busy || state?.status === 'saving'}>
    {repairPrivateReports ? <p className="modal-intro">{tr("用原绑定账号扫码，确认当前应用的单聊接收权限。此操作不更换应用，也不需要重新进行个人授权。")}</p>
      : repairBot ? <p className="modal-intro">{tr("在飞书确认当前应用的机器人发送消息权限并发布。此操作不更换应用或个人账号。")}</p>
      : action === 'replace' ? <p className="modal-intro">{tr("请用当前飞书账号扫码，选择或创建要更换的应用，再完成个人文档授权。")}</p>
      : action === 'rebind' ? <p className="modal-intro">{tr("请用要绑定的飞书账号扫码，选择该账号的应用，再用同一账号完成个人文档授权。")}</p>
      : <p className="modal-intro">{tr("1. 扫码登录要使用的飞书账号。")}<br/>{tr("2. 在飞书页面选择已有应用或创建新应用并确认。")}<br/>{tr("3. 返回工作台，继续个人文档授权。")}</p>}
    {!restricted && state?.status === 'awaiting_scan' && <div className="binding-qr"><a className="doc-link" href={state.authorizationUrl} target="_blank" rel="noreferrer">{tr("打开飞书应用绑定页")}</a><QrImage phase="registration" state={state} trace={trace} alt={tr("飞书账号登录与应用绑定二维码")}/></div>}
    {!error && (!state || state.status === 'initializing') && <p role="status">{tr("正在生成应用绑定二维码…")}</p>}{state?.status === 'saving' && <p role="status">{tr("正在保存应用配置…")}</p>}
    {credentialsBlocked ? <p role="alert">{tr("飞书在保存应用凭据时返回安全策略限制（21001）。请检查应用是否已发布、账号是否有权使用该应用。工作台未切换应用。")}</p> : (error || state?.error) && <BindingError error={error || state.error} onLocateTask={onLocateTask} onOpenTask={onOpenTask}/>}
    {restricted && !credentialsBlocked && !repairBot && !repairPrivateReports && <p>{tr('重复扫码无法解除账号限制。请切换到可用的飞书账号后重新绑定。')}</p>}
    <div className="modal-footer"><button className="secondary" disabled={busy || state?.status === 'saving'} onClick={close}>{tr("取消")}</button>{onRetry && !restricted && <button className="secondary" disabled={busy} onClick={onRetry}>{tr("重新检查绑定")}</button>}<button className="primary" disabled={busy || (!error && (!state || ['initializing', 'saving', 'completed'].includes(state.status)))} onClick={() => start(true)}>{restricted && !credentialsBlocked && !repairBot && !repairPrivateReports ? tr('切换账号重新绑定') : tr("重新获取应用绑定二维码")}</button></div>
  </Dialog>;
}

function BindingError({error,onLocateTask,onOpenTask,cliHelp=true}) {
  if (error?.code === policyCode || error === policyMessage || error?.message === policyMessage) return <PolicyAlert bot={error?.policySource==='bot'}/>;
  const reasons={queued:tr('排队中'),researching:tr('调研中'),waiting_save:tr('等待保存'),uploading:tr('上传中'),upload_pending:tr('上传待确认'),finishing:tr('正在收尾')};
  const blockers=(onLocateTask || onOpenTask) && error?.code==='FEISHU_TASKS_BUSY' ? error.blockers??[] : [];
  return <div className="form-error binding-task-error" role="alert"><p>{displayError(typeof error==='string'?error:error.message)}</p>
    {cliHelp && (['LARK_CLI_NOT_FOUND','LARK_CLI_INCOMPATIBLE'].includes(error?.code) || /(?:Lark|lark|飞书)\s*CLI/.test(error?.message ?? error ?? '')) && <LarkCliSetup/>}
    {blockers.length>0 && <ul aria-label={tr("阻塞绑定的任务")}>{blockers.map(item=><li key={item.id}><div><strong>{item.title}</strong><span>{reasons[item.reason]??tr('执行中')}</span></div><div className="binding-task-actions">
      {onLocateTask && <button className="secondary" onClick={()=>onLocateTask(item)}>{tr("定位卡片")}</button>}
      {item.canOpenSession && onOpenTask && <button className="secondary" onClick={()=>onOpenTask(item)}>{tr("打开会话")}</button>}
    </div></li>)}</ul>}
  <RepairButton area="feishu" message={typeof error==="string" ? error : error.message}/></div>;
}

function Dialog({ title, children, onClose, busy, closeLabel = tr('关闭飞书绑定'), Icon = Library }) {
  const container = useRef(null), first = useRef(null);
  useEffect(() => { const previous = document.activeElement; first.current?.focus(); return () => previous?.focus(); }, []);
  useEffect(() => {
    function keyDown(e) {
      if (e.key === 'Escape') { e.preventDefault(); if (!busy) onClose(e); return; }
      if (e.key !== 'Tab') return;
      const els = [...container.current.querySelectorAll('button:not(:disabled), a[href], input:not(:disabled)')];
      if (!container.current.contains(document.activeElement) ||
          (e.shiftKey ? document.activeElement === els[0] : document.activeElement === els.at(-1))) {
        e.preventDefault(); (e.shiftKey ? els.at(-1) : els[0])?.focus();
      }
    }
    document.addEventListener('keydown', keyDown);
    return () => document.removeEventListener('keydown', keyDown);
  }, [onClose, busy]);
  return <div className="modal-backdrop"><section ref={container} className="modal binding-dialog" role="dialog" aria-modal="true" aria-label={title}><div className="modal-heading"><Icon size={24}/><button ref={first} className="icon-button" aria-label={closeLabel} disabled={busy} onClick={onClose}><X size={20}/></button></div><h2>{title}</h2>
    {children}</section></div>;
}

export { Dialog as BindingDialog };

// Authorize the current application in place. The underlying form (including
// its idempotency key) stays mounted and only the user can submit it again.
export function DriveAuthorization({ onClose, onVerified }) {
  const dialog=useRef(null), trace=useRef(null), lock=useRef(false);
  const [flow,setFlow]=useState(null), [busy,setBusy]=useState(false), [error,setError]=useState(null);
  const expired=useExpiredAuthorization(flow,error);
  async function authorize(complete=false) {
    if (lock.current) return;
    lock.current=true;
    setBusy(true);
    setError(null);
    try {
      if (!complete) {
        setFlow(null);
        trace.current=newConnectionTrace('rebind');
        connectionEvent(trace.current,'clicked','binding',{status:'started'});
      }
      const value=await tracedConnectionRequest(complete?'/feishu-binding/complete':'/feishu-binding',
        complete?{flowId:flow.flowId}:{rebind:true},'POST',trace.current);
      connectionEvent(trace.current,'response','binding',{...value,status:value.bound?'bound':'waiting'});
      if (!value.bound && value.flowId) setFlow(value);
      else {
        setFlow(null);
        if (!await onVerified(value)) setError(new Error(tr('仍缺少云盘目录读取权限，请确认当前飞书应用已开通该权限后再授权。')));
      }
    } catch (cause) { setError(cause); }
    finally { lock.current=false; setBusy(false); }
  }
  useEffect(()=>{
    dialog.current.showModal();
    void authorize();
  },[]);
  return <dialog ref={dialog} className="workbench-model-dialog drive-authorization" aria-labelledby="drive-authorization-title"
      onKeyDown={event=>event.stopPropagation()} onCancel={event=>{event.preventDefault();if(!busy)onClose();}}>
    <h2 id="drive-authorization-title">{tr('补充飞书目录权限')}</h2>
    <p>{tr('请用当前飞书账号扫码，允许读取云盘目录。返回后请核对内容并再次提交。')}</p>
    {expired ? <ExpiredAuthorization/> : error?.code!==policyCode && flow?.authorizationUrl && <PersonalQr state={flow} trace={trace.current}/>}
    {busy && <p role="status">{flow ? tr('正在核验，请稍候…') : tr('正在生成个人授权二维码…')}</p>}
    {error && !expired && (error.code===policyCode ? <PolicyAlert bot={error.policySource==='bot'}/> :
      <p role="alert" className="form-error">{displayError(error.message)}</p>)}
    <div className="workbench-model-actions">
      <button type="button" disabled={busy} onClick={onClose}>{tr('取消')}</button>
      {error?.code!==policyCode && (flow && !expired ? <ConfirmAuthorization busy={busy} error={error} onConfirm={()=>authorize(true)}/> :
        !busy && <button type="button" onClick={()=>authorize()}>{tr('重新获取个人授权二维码')}</button>)}
    </div>
  </dialog>;
}
