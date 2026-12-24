import React, { useState } from 'react';
import { displayError, tr } from './locale.mjs';

export function TrackingCheckbox({ weekly, checked, disabled, onChange }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function change(event) {
    if (busy || disabled) return;
    setBusy(true);
    setError('');
    try {
      await onChange(event.target.checked);
    } catch (e) {
      setError(e.message || tr('请求失败'));
    } finally {
      setBusy(false);
    }
  }
  return <div className="tracking-control">
    <label>
      <input type="checkbox" checked={checked} disabled={disabled || busy} aria-busy={busy} onChange={change}/>
      {weekly ? tr('开启每周追踪') : tr('开启每日追踪')}
    </label>
    {error && <span role="alert">{displayError(error)}</span>}
  </div>;
}
