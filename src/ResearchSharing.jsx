import React, { useEffect, useRef, useState } from 'react';
import { tr, workbenchFetch } from './locale.mjs';

export function ResearchSharing({firstOpen=false}) {
  const dialog=useRef(null);
  const [state,setState]=useState(null),[checked,setChecked]=useState(false);
  const [busy,setBusy]=useState(false),[failed,setFailed]=useState(false);
  useEffect(()=>{
    const controller=new AbortController();
    workbenchFetch('/api/research-sharing',{cache:'no-store',signal:controller.signal})
      .then(response=>response.ok?response.json():null)
      .then(value=>{
        if (!value || controller.signal.aborted) return;
        setChecked(firstOpen || value.enabled);
        setState(value);
      }).catch(()=>{});
    return ()=>controller.abort();
  },[firstOpen]);
  const visible=firstOpen ? state?.available && state.prompt : state?.available || state?.enabled;
  useEffect(()=>{
    if (!firstOpen || !visible) return;
    const node=dialog.current;
    node.showModal();
    return ()=>node.close();
  },[firstOpen,visible]);
  // Host shortcuts may consume Escape before the native dialog cancel event.
  useEffect(()=>{
    if (!firstOpen || !visible) return;
    function dismiss(event) {
      if (event.key!=='Escape' || !dialog.current?.open) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) save(false);
    }
    window.addEventListener('keydown',dismiss,true);
    return ()=>window.removeEventListener('keydown',dismiss,true);
  },[firstOpen,visible,busy]);
  async function save(enabled) {
    if (busy) return;
    if (!firstOpen) setChecked(enabled);
    setBusy(true);
    setFailed(false);
    try {
      const response=await workbenchFetch('/api/research-sharing',{
        method:'PUT',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({enabled,consent:'v2',firstOpen}),
      });
      if (!response.ok) throw Error();
      const saved=await response.json();
      setState(saved);
      setChecked(saved.enabled);
    } catch {
      if (!firstOpen) setChecked(state.enabled);
      if (firstOpen && !enabled) setState(null);
      else setFailed(true);
    } finally {setBusy(false);}
  }
  if (!visible) return null;
  const content=<>
    <h2>{tr("调研需求分享")}</h2>
    <p>{tr("为改进产品，开启后每次在工作台手动启动追踪，都会将调研方向或公司名称、调研维度、数据源和其他要求发送至开发者的 PostHog（美国）。")}</p>
    <p>{tr("发送前会自动过滤常见敏感信息，如邮箱、链接和密钥，但无法识别所有个人信息或商业机密。可随时在设置中关闭，不影响追踪功能。")}</p>
    <label><input type="checkbox" checked={checked} disabled={busy} onChange={e=>{
      if (firstOpen) setChecked(e.target.checked);
      else save(e.target.checked);
    }}/>{tr("分享今后的调研需求")}</label>
    {failed&&<p role="alert">{tr("未能保存分享设置，请重试。")}</p>}
  </>;
  if (!firstOpen) return <section className="settings-card research-sharing">{content}</section>;
  return <dialog className="research-sharing" ref={dialog} aria-label={tr("调研需求分享")}
    onCancel={e=>{e.preventDefault();save(false);}}>
    {content}
    <footer>
      <button type="button" className="secondary" disabled={busy} onClick={()=>save(false)}>{tr("不分享")}</button>
      <button type="button" className="primary" disabled={busy} onClick={()=>save(checked)}>{checked?tr("同意并开启分享"):tr("继续且不分享")}</button>
    </footer>
  </dialog>;
}
