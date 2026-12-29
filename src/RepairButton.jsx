import { displayError, tr, workbenchFetch } from './locale.mjs';
import React, { createContext, useContext, useRef, useState } from 'react';
import { recoveryAction, repairTarget, repairableReport } from '../server/repair-routing.mjs';
import { Wrench } from 'lucide-react';
import { hostOrigin } from './host-origin.mjs';
import './repair.css';

function alertText(button) {
  // Only take the adjacent error. Never collect a surrounding report, form,
  // account details, links, stack traces or the text of the recovery controls.
  const alert = button.closest('[role="alert"],.industry-error')?.cloneNode(true);
  if (!alert) return '';
  for (const control of alert.querySelectorAll('button,a,svg,input,textarea,pre,code,ul,ol,details,[data-repair]')) control.remove();
  return alert.textContent.trim();
}

function openRepair(origin, payload) {
  return new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID();
    function done(error,action) {
      clearTimeout(timeout);
      window.removeEventListener('message', receive);
      if (error) reject(new Error(error));
      else resolve(action);
    }
    function receive(event) {
      const result = event.data;
      if (event.source !== window.parent || event.origin !== origin ||
        result?.type !== 'industry-research:session-result' || result.requestId !== requestId) return;
      done(result.ok ? null : result.error || tr('无法打开修复会话，请稍后重试。'),result.action);
    }
    const timeout = setTimeout(() => done(tr('连接超时，请在 DSH 工作区核对原生会话。')), 30000);
    window.addEventListener('message', receive);
    window.parent.postMessage({ type:'industry-research:repair', taskId:requestId, requestId,
      ...payload }, origin);
  });
}

export const RepairActions = createContext(null);

export function retryLabel(task, fallback = tr('重试')) {
  return recoveryAction(task) === 'retry' ? tr('重新尝试') : fallback;
}

export function RepairButton({area, message, task, hasRetry = false, launcher = false}) {
  const actions = useContext(RepairActions);
  const reportTaskId = task?.taskId ?? task?.id;
  const action = launcher ? null : actions?.blocked ? 'settings' : recoveryAction(task, task?.error || message);

  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const lock = useRef(false);
  const query = new URLSearchParams(location.search);
  if (query.get('embed') !== 'dsh' || window.parent === window) return null;
  const target = repairTarget(area,reportTaskId);
  if (!launcher && (!target || (task && (target !== 'report' || !repairableReport(task))))) return null;
  // Report cards already offer manual retry. Reuse that control and its lock.
  if (action === 'retry' && hasRetry) return null;
  async function send(event) {
    event.stopPropagation();
    if (lock.current) return;
    const origin = hostOrigin(document.referrer, query.get('hostOrigin'));
    if (!origin) return setError(tr('请从 DSH 重新打开工作台。'));
    const payload = launcher ? {openOnly:true} : {
      area, ...(reportTaskId && {reportTaskId}),
      message:((typeof message === 'string' && message) || alertText(event.currentTarget) || tr('工作台操作失败')).slice(0,1200),
    };
    lock.current = true;
    setBusy(true); setError('');
    try {
      const next = action || await openRepair(origin,payload);
      if (next === 'settings') {
        if (!actions?.openModel()) setError(tr('请在 DSH 的模型设置中检查可用模型、密钥和额度。'));
      } else if (next === 'retry') {
        if (reportTaskId && actions) await actions.retry({id:reportTaskId});
        else setError(tr('请返回原任务重新尝试。'));
      }
    }
    catch (cause) { setError(cause.message); }
    finally { lock.current = false; setBusy(false); }
  }
  return <span data-repair="" className={launcher ? 'repair-launcher' : undefined}>
    <button type="button" disabled={busy} aria-busy={busy} onClick={send}>
      {!action && <Wrench size={launcher ? 15 : 13} aria-hidden="true"/>}
      {busy ? tr('正在连接…') : launcher ? tr('让AI修复问题') : action === 'settings' ? tr('检查模型设置') : action === 'retry' ? tr('重新尝试') : tr('让AI修复')}
    </button>
    {error && <span role="status">{displayError(error)}</span>}
  </span>;
}

export function useDriveCheck(action,key,setError) {
  const actions=useContext(RepairActions);
  const [verified,setVerified]=useState(false);
  function record(result) {
    void workbenchFetch('/api/drive-recovery',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({action,key:key.current,result})}).catch(()=>{});
  }
  function check(error) {
    if (!action || !actions?.authorizeDrive || (!actions.driveMissing && error?.code!=='FEISHU_DRIVE_SCOPE_REQUIRED')) return true;
    if (!error?.driveCheck) record('blocked');
    setVerified(false);
    setError({driveCheck:true,code:'FEISHU_DRIVE_SCOPE_REQUIRED',
      message:tr('请先补充飞书云盘目录读取权限。已保留填写内容，授权后可继续提交。')});
    return false;
  }
  function authorize() {
    record('started');
    actions.authorizeDrive(()=>{setError('');setVerified(true);},record);
  }
  return {check,authorize:action?authorize:undefined,verified,headers:verified?{'X-Drive-Recovery':'verified'}:{}};
}

export function SubmissionError({ error, clear, drive }) {
  const actions=useContext(RepairActions);
  if (!error) return drive?.verified ? <p role="status">{tr('目录权限已确认，请核对内容并继续提交。')}</p> : null;
  const model=['MODEL_AUTH_PAUSED','MODEL_RATE_PAUSED','MODEL_NETWORK_PAUSED'].includes(error.code);
  return <div role="alert" className="industry-error">{displayError(error.message ?? error)}
    {error.code==='FEISHU_DRIVE_SCOPE_REQUIRED' && actions?.authorizeDrive &&
      <button type="button" className="secondary" onClick={drive?.authorize ?? (()=>actions.authorizeDrive(clear))}>{tr('补充飞书目录权限')}</button>}
    {model && actions?.openModel && <button type="button" className="secondary" onClick={actions.openModel}>{tr('检查模型设置')}</button>}
  </div>;
}
