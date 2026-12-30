import { tr } from './locale.mjs';
import React, { useEffect, useRef, useState } from 'react';
import qqGroup from '../docs/qq-group.jpg';
import wechatSupport from '../docs/wechat-support.jpg';
import { ShieldCheck } from 'lucide-react';
import { PlatformLogs } from './RuntimeLogs.jsx';
import { FeishuDiagnostics } from './FeishuDiagnostics.jsx';

function VersionSettings({ feedbackRef }) {
  const [health, setHealth] = useState(null);
  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/health', { cache: 'no-store', signal: controller.signal })
      .then(response => response.ok ? response.json() : null)
      .then(setHealth).catch(() => {});
    return () => controller.abort();
  }, []);
  return <>
    <section className="settings-card" aria-label={tr("版本信息")}>
      <div className="settings-card-heading"><div><h2>{tr("版本信息")}</h2><p>{tr("当前运行的资讯追踪平台版本")}</p></div><ShieldCheck size={22}/></div>
      <div className="settings-version-number">{health?.version ?? '—'}</div>
      <p>{tr("通过 npm 安装的用户，可在 DSH「插件 → 已安装」中打开本插件的详情页更新。")}</p>
    </section>
    <section ref={feedbackRef} tabIndex={-1} className="settings-card settings-feedback" aria-labelledby="feedback-heading">
      <div className="settings-card-heading">
        <div><h2 id="feedback-heading">{tr("问题反馈与交流")}</h2><p>{tr("加入 QQ 群聊或客服微信，反馈问题，交流建议和使用心得。")}</p></div>
      </div>
      {/^[0-9a-f]{12}$/.test(health?.startupDiagnosticId) && <p>{tr("反馈时可附上本次启动的诊断编号")} <code style={{userSelect:'all'}}>{health.startupDiagnosticId}</code></p>}
      <div className="feedback-channels">
        <figure><figcaption>{tr("QQ 群")}</figcaption><img src={qqGroup} alt={tr("资讯追踪平台交流 QQ 群二维码")}/></figure>
        <figure><figcaption>{tr("客服微信")}</figcaption><img src={wechatSupport} alt={tr("资讯追踪平台客服微信 DSH buddy 二维码")}/></figure>
      </div>
    </section>
  </>;
}

export function Settings({ restricted, requireFeishu, initialIntent, focusFeedback }) {
  const feedbackRef = useRef(null);
  useEffect(() => {
    if (!focusFeedback || !feedbackRef.current) return;
    feedbackRef.current.focus({ preventScroll:true });
    feedbackRef.current.scrollIntoView({ block:'start' });
  }, [focusFeedback]);
  const [tab, setTab] = useState(!focusFeedback && initialIntent === 'settings-logs' ? 'logs' : 'version');
  const tabs = [['version', tr('版本信息')], ['logs', tr('平台日志')]];
  return <section className="industry-content settings-page">
    <div className="industry-library-tabs" role="tablist" aria-label={tr("工作台设置")} onKeyDown={event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === 'Home' ? 'version' : event.key === 'End' ? 'logs' : tab === 'version' ? 'logs' : 'version';
      setTab(next); event.currentTarget.querySelector('#settings-' + next)?.focus();
    }}>{tabs.map(([value, label]) => <button key={value} id={'settings-' + value} role="tab" aria-selected={tab === value} aria-controls="settings-panel" tabIndex={tab === value ? 0 : -1} onClick={() => setTab(value)}>{label}</button>)}</div>
    <div id="settings-panel" role="tabpanel" aria-labelledby={'settings-' + tab}>{tab === 'version' ? <VersionSettings feedbackRef={feedbackRef}/> :
      restricted ? <FeishuDiagnostics onUnlock={()=>requireFeishu('settings-logs')}/> : <PlatformLogs embedded/>}</div>
  </section>;
}
