import React, { useRef, useState } from 'react';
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

function openRepair(origin, area, message) {
  return new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID();
    function done(error) {
      clearTimeout(timeout);
      window.removeEventListener('message', receive);
      if (error) reject(new Error(error));
      else resolve();
    }
    function receive(event) {
      const result = event.data;
      if (event.source !== window.parent || event.origin !== origin ||
        result?.type !== 'industry-research:session-result' || result.requestId !== requestId) return;
      done(result.ok ? null : result.error || '无法打开管家会话，请稍后重试。');
    }
    const timeout = setTimeout(() => done('连接超时，请在 DSH 工作区核对管家会话。'), 30000);
    window.addEventListener('message', receive);
    window.parent.postMessage({ type:'industry-research:repair', taskId:requestId, requestId,
      area, message:message.slice(0,1200) }, origin);
  });
}

export function RepairButton({area, message}) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const lock = useRef(false);
  const query = new URLSearchParams(location.search);
  if (query.get('embed') !== 'dsh' || window.parent === window) return null;
  async function send(event) {
    event.stopPropagation();
    if (lock.current) return;
    const origin = hostOrigin(document.referrer, query.get('hostOrigin'));
    if (!origin) return setError('请从 DSH 重新打开工作台。');
    const text = (typeof message === "string" && message) || alertText(event.currentTarget) || '工作台操作失败';
    lock.current = true;
    setBusy(true); setError('');
    try { await openRepair(origin,area,text); }
    catch (cause) { setError(cause.message); }
    finally { lock.current = false; setBusy(false); }
  }
  return <span data-repair="">
    <button type="button" disabled={busy} aria-busy={busy} onClick={send}>
      <Wrench size={13} aria-hidden="true"/>{busy ? '正在连接…' : '让AI修复'}
    </button>
    {error && <span role="status">{error}</span>}
  </span>;
}
