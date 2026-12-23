import { tr, dateLocale } from './locale.mjs';
import React, { useEffect, useState } from 'react';

const stages = () => ({ binding_status:tr('授权状态检查'), binding_start:tr('扫码前检查'), login_confirm:tr('个人授权确认'), binding_complete:tr('授权后核验') });
const responses = () => ({ valid:tr('响应可解析'), invalid_json:tr('响应无法解析'), invalid_schema:tr('身份字段不完整'), rejected:tr('请求被拒绝'), no_output:tr('未收到有效响应') });

// Guests fetch only the bounded, redacted projection, never the full log.
export function FeishuDiagnostics({ onUnlock }) {
  const [rows,setRows] = useState(null);
  const [revision,refresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setRows(null);
    fetch('/api/feishu-monitor/diagnostics', {cache:'no-store',signal:controller.signal})
      .then(response => response.ok ? response.json() : null)
      .then(value => { if (!controller.signal.aborted) setRows(Array.isArray(value?.checks) ? value.checks : false); })
      .catch(() => { if (!controller.signal.aborted) setRows(false); });
    return () => controller.abort();
  },[revision]);
  return <section className="feishu-diagnostics" aria-label={tr("飞书连接诊断")}>
    <header><strong>{tr("飞书连接诊断")}</strong><button type="button" className="secondary" onClick={()=>refresh(n=>n+1)}>{tr("刷新诊断")}</button></header>
    <p>{tr("仅显示本次启动以来最近 12 条授权检查。反馈时可提供时间和错误码。")}</p>
    {rows?.length ? <ol>{rows.map((row,index)=><li key={index}>
      <time>{new Date(row.at).toLocaleTimeString(dateLocale(),{hour12:false})}</time> · {stages()[row.operation]} · {row.durationMs} ms
      <div><code>{row.code}</code> · {responses()[row.responseKind]}{Number.isInteger(row.cliExitCode) && tr(' · 退出码 ')+row.cliExitCode}</div>
    </li>)}</ol> : <p role="status">{rows===null ? tr('正在读取诊断…') : rows===false ? tr('无法读取诊断，请稍后刷新。') : tr('暂无记录，请重新检查绑定后刷新。')}</p>}
    {onUnlock && <button type="button" className="secondary" onClick={onUnlock}>{tr("绑定后查看完整日志")}</button>}
  </section>;
}

export function DiagnosticsToggle() {
  const [open,setOpen]=useState(false);
  return <div className="feishu-diagnostics-toggle">
    <button className="secondary" type="button" aria-expanded={open} onClick={()=>setOpen(!open)}>{open?tr('收起连接诊断'):tr('查看连接诊断')}</button>
    {open && <FeishuDiagnostics/>}
  </div>;
}
