import { displayError, tr, workbenchFetch } from './locale.mjs';
import { RepairButton } from './RepairButton.jsx';
import React, { useRef, useState } from 'react';

const json = (method, body) => ({method, headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)});
async function request(path, options) {
  const response = await workbenchFetch(path, options);
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error || tr('无法读取文件夹，请检查链接及访问权限')), {code:result.code});
  return result;
}

export function StorageLocation({ config, topicId, category, onSaved = () => window.location.reload() }) {
  const dialog = useRef(null);
  const current = config?.feishuRoot?.locations?.[topicId ?? category ?? 'library']?.url;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [value, setValue] = useState('');
  const [scope, setScope] = useState('');
  const [rootUrl, setRootUrl] = useState('');
  const [phase, setPhase] = useState('ready');
  const [rootChanged, setRootChanged] = useState(false);
  const checking = phase === 'checking';
  const needsRoot = phase === 'missing';
  const checkId = useRef(0);

  async function checkRoot() {
    const id = ++checkId.current;
    setPhase('checking');
    setError('');
    try {
      const resolved = await request('/api/config?resolveRootFor=' + encodeURIComponent(config.documentScope),
        {cache:'no-store',signal:AbortSignal.timeout(25000)});
      if (id !== checkId.current) return;
      if (resolved.feishuRootError) throw new Error(resolved.feishuRootError);
      if (!resolved.documentScope) throw new Error(tr('无法确认当前飞书根目录，请重新检查。'));
      setScope(resolved.documentScope);
      setRootChanged(resolved.documentScope !== config.documentScope);
      setPhase(resolved.feishuRoot?.folderToken ? 'ready' : 'missing');
    } catch (e) {
      if (id !== checkId.current) return;
      setError(e.message);
      setPhase('retry');
    }
  }
  function open() {
    setScope(config.documentScope);
    setValue(current || '');
    setRootUrl('');
    setRootChanged(false);
    setError('');
    setPhase('ready');
    dialog.current.showModal();
    if ((category || topicId) && !config.feishuRoot?.folderToken) void checkRoot();
  }
  function cancel() {
    ++checkId.current;
    dialog.current.close();
    if (rootChanged) window.location.reload();
  }
  async function save(folderUrl) {
    if (busy || checking || phase === 'retry') return;
    setBusy(true);
    setError('');
    let activeScope = scope;
    try {
      if (needsRoot) {
        const result = await request('/api/storage-location/root', json('POST', {
          scope, folderUrl:rootUrl.trim(), targetUrl:folderUrl,
        }));
        activeScope = result.documentScope;
        setScope(activeScope);
        setRootChanged(true);
        setPhase('ready');
      }
      await request('/api/storage-location', json('PUT', { scope:activeScope, topicId, category, folderUrl }));
      if (activeScope !== config.documentScope) return window.location.reload();
      await onSaved();
      dialog.current?.close();
    } catch (e) {
      if (e.code === 'FEISHU_ROOT_REQUIRED') setPhase('missing');
      else setError(e.message);
    } finally { setBusy(false); }
  }
  return <>
    <button className="location-edit" type="button" onClick={open}>{tr("修改存储位置")}</button>
    <dialog className="location-dialog" ref={dialog} aria-label={tr("修改存储位置")} onCancel={e => { e.preventDefault(); if (!busy) cancel(); }}>
      <form onSubmit={e => { e.preventDefault(); save(value.trim()); }}>
        <h2>{tr("修改存储位置")}</h2>
        <p>{category ? tr('请选择') + ({daily:tr('日报'), weekly:tr('周报'), internal:tr('其他资料'), analysis:tr('友商分析'), topics:tr('主题追踪')})[category] + tr('文件夹。') : topicId ? tr('请选择本主题的专用文件夹。初始总报保存在这里，日报保存在其「日报」子目录。') : tr('请选择公司档案文件夹。公司资料和公司索引将直接保存在这里。')}</p>
        <p>{tr("切换后将读取新目录，后续更新写入新目录。原文件不会移动或删除。")}</p>
        <label>{tr("飞书文件夹链接")}<input type="url" required value={value} disabled={busy} autoFocus
          placeholder="https://…feishu.cn/drive/folder/…" onChange={e => setValue(e.target.value)}/></label>
        {checking && <p role="status">{tr("正在检查飞书根目录…")}</p>}
        {needsRoot && <section className="location-root">
          <h3>{tr("设置飞书根目录")}</h3>
          <p>{tr("尚未找到工作台根目录。请另选一个已有文件夹作为整个工作台的根目录，不能与上面的目标文件夹相同。")}</p>
          <label>{tr("飞书根目录链接")}<input type="url" required maxLength={2000} value={rootUrl} disabled={busy}
            placeholder="https://…feishu.cn/drive/folder/…" onChange={e => setRootUrl(e.target.value)}/></label>
        </section>}
        {rootChanged && <p role="status">{tr("已确认飞书根目录。")}</p>}
        {error && <p role="alert">{displayError(error)}{phase === 'ready' && <RepairButton area="storage"/>}</p>}
        <footer>
          {current && phase === 'ready' && <button type="button" className="location-edit" disabled={busy} onClick={() => save(null)}>{tr("恢复默认位置")}</button>}
          <button type="button" className="secondary" disabled={busy} onClick={cancel}>{tr("取消")}</button>
          {phase === 'retry' ? <button type="button" className="primary" onClick={checkRoot}>{tr("重新检查根目录")}</button> :
            <button className="primary" disabled={busy || checking}>{busy ? tr('正在核对目录…') :
              needsRoot ? tr("设置根目录并保存位置") : tr('保存并刷新')}</button>}
        </footer>
      </form>
    </dialog>
  </>;
}
