import { tr } from './locale.mjs';
import React, { useState } from 'react';
import { ArrowRight, CheckCircle2, Circle, X } from 'lucide-react';
import { version } from '../package.json';
import './getting-started.css';

const dismissalKey = 'dsh-follow:guide-dismissed';
let dismissedVersion;

function alreadyDismissed() {
  if (dismissedVersion === version) return true;
  try { return localStorage.getItem(dismissalKey) === version; }
  catch { return false; }
}

export function GettingStarted({ setup, items, companyDaily, onResearch, onDaily, selected }) {
  const [hidden, setHidden] = useState(alreadyDismissed);
  if (hidden) return null;

  function dismiss() {
    dismissedVersion = version;
    setHidden(true);
    try { localStorage.setItem(dismissalKey, version); }
    catch { /* Embedded browsers can restrict persistent storage. */ }
  }

  const topics = items.filter(item => !item.deletion);
  const target = topics.find(item => item.topic.topicId === selected) ?? topics[0];
  const daily = companyDaily || topics.some(item => item.schedule?.enabled);
  const steps = [
    { label: tr('绑定飞书'), done: setup.bound, run: setup.bind },
    { label: tr('绑定微信'), done: setup.wechat, run: setup.openWechat },
    { label: tr('选择模型'), done: setup.model?.selection, run: setup.openModel,
      hint: setup.model?.available ? '' : tr('请在 DSH 中配置模型') },
    { label: tr('启动主题调研'), done: topics.length > 0, run: onResearch },
    { label: tr('设置日报'), done: daily, run: () => onDaily(target),
      hint: target ? '' : tr('请先启动主题调研') },
  ];
  const completed = steps.filter(step => step.done).length;
  return <section className="tracking-guide" aria-label={tr("使用引导")}>
    <div className="tracking-guide-header">
      <strong>{completed === steps.length ? tr('追踪设置已完成') : tr('开始使用资讯追踪')}</strong>
      <span>{completed} / {steps.length}</span>
      <button type="button" onClick={dismiss} aria-label={tr("关闭使用引导")}><X size={16}/></button>
    </div>
    <ol>{steps.map(({ label, done, run, hint }, index) => <li key={label}>
      {index > 0 && <ArrowRight className="guide-arrow" size={16} aria-hidden="true"/>}
      {done ? <span className="guide-complete"><CheckCircle2 size={16} aria-hidden="true"/>{label}<span className="guide-result">{tr("已完成")}</span></span>
        : <button type="button" onClick={run} disabled={Boolean(hint)} title={hint} aria-label={tr('引导：') + label}>
          <Circle size={15} aria-hidden="true"/>{label}{hint && <small>{hint}</small>}
        </button>}
    </li>)}</ol>
  </section>;
}
