import React, { useEffect, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { PlatformLogs } from './RuntimeLogs.jsx';
import { WeChatSettings } from './WeChatSettings.jsx';

const tabs = [['version', '版本信息'], ['logs', '平台日志'], ['wechat', '微信推送']];

function VersionSettings() {
  const [version, setVersion] = useState(null);
  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/health', { cache: 'no-store', signal: controller.signal })
      .then(response => response.ok ? response.json() : null)
      .then(value => setVersion(value?.version ?? null)).catch(() => {});
    return () => controller.abort();
  }, []);
  return <section className="settings-card" aria-label="版本信息">
    <div className="settings-card-heading"><div><h2>版本信息</h2><p>当前运行的资讯追踪平台版本</p></div><ShieldCheck size={22}/></div>
    <div className="settings-version-number">{version ?? '—'}</div>
    <p>通过 npm 安装的用户，可在 DSH「插件 → 已安装」中打开本插件的详情页更新。</p>
  </section>;
}

export function Settings({ restricted, requireFeishu, initialIntent }) {
  const [tab, setTab] = useState(initialIntent === 'settings-logs' ? 'logs' : 'version');
  const choose = value => value === 'logs' && restricted ? requireFeishu('settings-logs') : setTab(value);
  return <section className="industry-content settings-page">
    <div className="industry-library-tabs" role="tablist" aria-label="工作台设置" onKeyDown={event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const current = tabs.findIndex(([value]) => event.target.id === 'settings-' + value);
      const index = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
        : (current + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
      const [next] = tabs[index];
      choose(next); event.currentTarget.querySelector('#settings-' + next)?.focus();
    }}>{tabs.map(([value, label]) => <button key={value} id={'settings-' + value} role="tab" aria-selected={tab === value} aria-controls="settings-panel" tabIndex={tab === value ? 0 : -1} onClick={() => choose(value)}>{label}</button>)}</div>
    <div id="settings-panel" role="tabpanel" aria-labelledby={'settings-' + tab}>
      {tab === 'version' ? <VersionSettings/> : tab === 'logs' ? <PlatformLogs embedded/> : <WeChatSettings/>}
    </div>
  </section>;
}
