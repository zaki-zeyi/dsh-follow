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
    { label: '绑定飞书', done: setup.bound, run: setup.bind },
    { label: '绑定微信', done: setup.wechat, run: setup.openWechat },
    { label: '选择模型', done: setup.model?.selection, run: setup.openModel,
      hint: setup.model?.available ? '' : '请在 DSH 中配置模型' },
    { label: '启动主题调研', done: topics.length > 0, run: onResearch },
    { label: '设置日报', done: daily, run: () => onDaily(target),
      hint: target ? '' : '请先启动主题调研' },
  ];
  const completed = steps.filter(step => step.done).length;
  return <section className="tracking-guide" aria-label="使用引导">
    <div className="tracking-guide-header">
      <strong>{completed === steps.length ? '追踪设置已完成' : '开始使用资讯追踪'}</strong>
      <span>{completed} / {steps.length}</span>
      <button type="button" onClick={dismiss} aria-label="关闭使用引导"><X size={16}/></button>
    </div>
    <ol>{steps.map(({ label, done, run, hint }, index) => <li key={label}>
      {index > 0 && <ArrowRight className="guide-arrow" size={16} aria-hidden="true"/>}
      {done ? <span className="guide-complete"><CheckCircle2 size={16} aria-hidden="true"/>{label}<span className="guide-result">已完成</span></span>
        : <button type="button" onClick={run} disabled={Boolean(hint)} title={hint} aria-label={'引导：' + label}>
          <Circle size={15} aria-hidden="true"/>{label}{hint && <small>{hint}</small>}
        </button>}
    </li>)}</ol>
  </section>;
}
