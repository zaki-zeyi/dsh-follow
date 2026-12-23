import { tr } from './locale.mjs';
import { RepairButton } from './RepairButton.jsx';
import React, { useEffect, useState } from 'react';
import { ArrowUpRight, RefreshCw, Search } from 'lucide-react';

function readCards(value) {
  if (!Array.isArray(value?.companies)) throw new Error('Invalid card list');
  return value.companies.map(({ name, url }) => {
    const link = new URL(url);
    if (typeof name !== 'string' || !name.trim() || link.protocol !== 'https:' || link.username || link.password) throw new Error('Invalid company card');
    return { name: name.trim(), url: link.href };
  });
}

// While checking, only show the toolbar. The parent keys this component by
// access phase so no old result can show up across identity transitions.
export function SharedCompanyCards({ enabled }) {
  const [result, setResult] = useState(null), [revision, setRevision] = useState(0);
  const [query, setQuery] = useState('');
  useEffect(() => {
    if (!enabled) return;
    const request = new AbortController();
    async function load() {
      try {
        const response = await fetch('/api/industry/shared-company-cards', { cache: 'no-store', signal: request.signal });
        if (!response.ok) throw new Error('Card list unavailable');
        const cards = readCards(await response.json());
        if (!request.signal.aborted) setResult({ cards });
      } catch {
        if (!request.signal.aborted) setResult({ failed: true });
      }
    }
    void load();
    return () => request.abort();
  }, [enabled, revision]);
  const term = query.trim().toLowerCase();
  const matches = result?.cards?.filter(card => card.name.toLowerCase().includes(term));
  return <section aria-labelledby="shared-company-title">
    <div className="industry-toolbar"><h2 id="shared-company-title">{tr("共享公司档案")}</h2><div>
      <label className="industry-search"><Search size={16} aria-hidden="true"/><input type="search" aria-label={tr("搜索公司名称")} placeholder={tr("搜索公司名称")} value={query} onChange={event => setQuery(event.target.value)}/></label>
      <button type="button" className="industry-icon" aria-label={tr("刷新共享公司档案")} disabled={!result} onClick={() => { setResult(null); setRevision(value => value + 1); }}><RefreshCw size={16} aria-hidden="true"/></button>
    </div></div>
    {!enabled ? null : !result ? <p role="status">{tr("正在读取共享公司档案…")}</p> : result.failed ? <p role="alert" className="industry-error">{tr("无法读取共享公司档案，请刷新重试。")}<RepairButton area="storage"/></p> : !matches.length ? <p role="status">{term ? tr('没有匹配的公司') : tr('暂无共享公司档案')}</p> :
      <div className="industry-cards">{matches.map(({ name, url }) => <article className="industry-company shared-company-card" key={url}>
        <a className="company-title" href={url} target="_blank" rel="noopener noreferrer" aria-label={tr`打开${name}的公司文档（新窗口）`}>{name}<ArrowUpRight size={18} aria-hidden="true"/></a>
      </article>)}</div>}
  </section>;
}
