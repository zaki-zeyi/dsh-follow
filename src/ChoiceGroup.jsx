import React, { useState } from 'react';

export function ChoiceGroup({ title, values, selected, onChange, onAdd, unavailable }) {
  const [custom, setCustom] = useState(''), [adding, setAdding] = useState(false);
  const selectable = values.filter(v => !unavailable?.has(v));
  const allSelected = selectable.length > 0 && selectable.every(v => selected.includes(v));
  return <fieldset className="industry-choices">
    <legend>{title}<button type="button" disabled={!selectable.length} onClick={() => onChange(allSelected ? [] : selectable)}>{allSelected ? '清空' : '全选'}</button></legend>
    <div>{values.map(v => <label key={v} title={unavailable?.has(v) ? '尚无全量信息报告' : undefined}>
      <input type="checkbox" disabled={unavailable?.has(v)} checked={selected.includes(v)} onChange={e => onChange(e.target.checked ? [...selected,v] : selected.filter(x => x !== v))}/>{v}
    </label>)}</div>
    {onAdd && <div className="industry-add">
      <input aria-label={'自定义' + title} maxLength={120} placeholder={'添加自定义' + title} value={custom} disabled={adding} onChange={e => setCustom(e.target.value)}/>
      <button type="button" disabled={adding || !custom.trim()} onClick={async () => { setAdding(true); try { if (await onAdd(custom.trim())) setCustom(''); } finally { setAdding(false); } }}>＋ 添加</button>
    </div>}
  </fieldset>;
}
