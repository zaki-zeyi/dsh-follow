import { optionLabel } from '../server/report-language.mjs';
import { isEnglish, tr } from './locale.mjs';
import React, { useState } from 'react';
import './choice-group.css';

export function ChoiceGroup({ title, companyNames = false, values, legacy = [], selected, onChange, onAdd, onRemove, unavailable, saving }) {
  const [custom, setCustom] = useState(''), [changing, setChanging] = useState(false);
  const catalog = new Set(values);
  const displayed = [...new Set([...values, ...legacy])];
  const selectable = displayed.filter(v => !unavailable?.has(v));
  const allSelected = selectable.length > 0 && selectable.every(v => selected.includes(v));
  const pending = changing || saving;
  async function add() {
    setChanging(true);
    try { if (await onAdd(custom.trim())) setCustom(''); }
    finally { setChanging(false); }
  }
  async function remove(value) {
    setChanging(true);
    try { await onRemove(value); }
    finally { setChanging(false); }
  }
  return <fieldset className="industry-choices" aria-label={title}>
    <legend>{title}<button type="button" disabled={!selectable.length} onClick={() => onChange(allSelected ? [] : selectable)}>{allSelected ? tr('清空') : tr('全选')}</button></legend>
    <div>{displayed.map(v => {
      const label = !companyNames && isEnglish() ? optionLabel(v) : v;
      const option = <label key={v} title={unavailable?.has(v) ? tr('尚无公司档案报告') : !catalog.has(v) ? tr('仅保留在此配置中') : undefined}>
        <input type="checkbox" disabled={unavailable?.has(v)} checked={selected.includes(v)} onChange={e => onChange(e.target.checked ? [...selected,v] : selected.filter(x => x !== v))}/>{label}
      </label>;
      return onRemove && catalog.has(v) ? <span className="industry-removable-choice" key={v}>
        {option}<button type="button" aria-label={tr('从可选项移除：') + label} title={tr("仅从可选项移除，不删除飞书文档")} disabled={pending} onClick={() => remove(v)}>×</button>
      </span> : option;
    })}{!displayed.length && <span className="industry-choices-empty">{tr("暂无可选项")}</span>}</div>
    {onAdd && <div className="industry-add">
      <input aria-label={isEnglish() ? 'Custom ' + title.toLowerCase() : tr('自定义') + title} maxLength={120} placeholder={isEnglish() ? 'Add a custom option' : tr('添加自定义') + title} value={custom} disabled={pending} onChange={e => setCustom(e.target.value)}/>
      <button type="button" disabled={pending || !custom.trim()} onClick={add}>{tr("＋ 添加")}</button>
    </div>}
  </fieldset>;
}
