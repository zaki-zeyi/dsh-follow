import { RepairButton } from './RepairButton.jsx';
import React, { useRef, useState } from 'react';

export function StorageLocation({ config, topicId, category, onSaved = () => window.location.reload() }) {
  const dialog = useRef(null);
  const current = config?.feishuRoot?.locations?.[topicId ?? category ?? 'library']?.url;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [value, setValue] = useState('');
  const [scope, setScope] = useState('');
  async function save(folderUrl) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/storage-location', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope, topicId, category, folderUrl }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || '无法读取文件夹，请检查链接及访问权限');
      await onSaved();
      dialog.current?.close();
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }
  return <>
    <button className="location-edit" type="button" onClick={() => {
      setScope(config.documentScope); setValue(current || ''); setError(''); dialog.current.showModal();
    }}>修改存储位置</button>
    <dialog className="location-dialog" ref={dialog} aria-label="修改存储位置" onCancel={e => busy && e.preventDefault()}>
      <form onSubmit={e => { e.preventDefault(); save(value.trim()); }}>
        <h2>修改存储位置</h2>
        <p>{category ? '请选择' + ({daily:'日报', weekly:'周报', internal:'其他资料', analysis:'友商分析', topics:'主题追踪'})[category] + '文件夹。' : topicId ? '请选择本主题的专用文件夹。初始总报保存在这里，日报保存在其「日报」子目录。' : '请选择公司档案文件夹。公司资料和公司索引将直接保存在这里。'}</p>
        <p>切换后将读取新目录，后续更新写入新目录。原文件不会移动或删除。</p>
        <label>飞书文件夹链接<input type="url" required value={value} disabled={busy} autoFocus
          placeholder="https://…feishu.cn/drive/folder/…" onChange={e => setValue(e.target.value)}/></label>
        {error && <p role="alert">{error}<RepairButton area="storage"/></p>}
        <footer>
          {current && <button type="button" className="location-edit" disabled={busy} onClick={() => save(null)}>恢复默认位置</button>}
          <button type="button" className="secondary" disabled={busy} onClick={() => dialog.current.close()}>取消</button>
          <button className="primary" disabled={busy}>{busy ? '正在核对目录…' : '保存并刷新'}</button>
        </footer>
      </form>
    </dialog>
  </>;
}
