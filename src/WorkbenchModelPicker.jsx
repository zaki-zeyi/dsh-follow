import { dateLocale, displayError, tr } from './locale.mjs';
import React, { useEffect, useRef, useState } from 'react';
import { Cpu } from 'lucide-react';
import './workbench-model-picker.css';

const endpoint = '/api/workbench-model';
const routeKey = (provider, model) => JSON.stringify([provider, model]);
function findModel(groups, key) {
  if (!key) return;
  const [provider, model] = JSON.parse(key);
  return groups.find(group => group.id === provider)?.models.find(item => item.id === model);
}
async function readModel(path, options) {
  const response = await fetch(endpoint + path, options);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || tr('暂时无法读取模型设置'));
  return body;
}

export function ModelPause({state, onResume, onChoose, pending}) {
  if (!state?.pause) return null;
  const auth = state.pause.reason === 'authentication';
  return <div className="industry-demo model-pause" role="alert">
    <span>{auth ? tr('模型连续鉴权失败，已暂停新调研。请检查 DSH 密钥或登录状态，确认修复后恢复，或切换模型。')
      : <>{state.pause.reason==='network'?tr('模型连续网络异常或超时，新调研暂停至 '):tr('模型限流，新调研暂停至 ')}{new Date(state.pause.retryAt).toLocaleTimeString(dateLocale())}{tr('。到时会先尝试一个待执行任务。')}</>}</span>
    {auth && onResume && <button type="button" className="secondary" disabled={pending} onClick={onResume}>{tr('已检查配置，恢复调研')}</button>}
    {state.available && onChoose && <button type="button" className="secondary" onClick={onChoose}>{auth ? tr('检查模型设置') : tr('切换模型')}</button>}
  </div>;
}

export function WorkbenchModelPicker({ buttonRef, onState }) {
  const dialog = useRef(null);
  const pendingLoad = useRef(null);
  const [state, setState] = useState(null);
  const [groups, setGroups] = useState([]);
  const [partial, setPartial] = useState(false);
  const [choice, setChoice] = useState('');
  const [effort, setEffort] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const efforts = findModel(groups, choice)?.reasoning?.efforts ?? [];

  useEffect(() => {
    let controller;
    const refresh = () => {
      if (document.hidden || dialog.current?.open) return;
      controller?.abort();
      controller=new AbortController();
      const {signal}=controller;
      readModel('', {signal}).then(next => {
        if (!signal.aborted && !dialog.current?.open)
          setState(previous => JSON.stringify(previous)===JSON.stringify(next) ? previous : next);
      }).catch(() => {});
    };
    refresh();
    const poll = setInterval(refresh,15000);
    window.addEventListener('focus',refresh);
    document.addEventListener('visibilitychange',refresh);
    return () => {
      clearInterval(poll);
      window.removeEventListener('focus',refresh);
      document.removeEventListener('visibilitychange',refresh);
      controller?.abort();
      pendingLoad.current?.abort();
    };
  }, []);

  async function loadChoices() {
    pendingLoad.current?.abort();
    const controller = new AbortController();
    pendingLoad.current = controller;
    setLoading(true);
    setError('');
    setGroups([]);
    setChoice('');
    setEffort('');
    try {
      const result = await readModel(state?.available ? '?catalog=true' : '', { signal: controller.signal });
      if (controller.signal.aborted) return;
      const groups = result.groups ?? [];
      setState(!groups.length && !result.partial ? {...result,blocked:true} : result);
      setGroups(groups);
      setPartial(result.partial);
      const current = result.selection;
      const key = current ? routeKey(current.provider, current.model) : '';
      const model = findModel(groups, key);
      if (model) {
        setChoice(key);
        if (model.reasoning?.efforts.some(level => level.id === current.reasoningEffort)) setEffort(current.reasoningEffort);
      }
    } catch (error) {
      if (!controller.signal.aborted) setError(error.message);
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  async function save(event) {
    event.preventDefault();
    if (!choice || loading || saving) return;
    setSaving(true);
    setError('');
    const [provider, model] = JSON.parse(choice);
    try {
      const body = { provider, model, ...(effort ? { reasoningEffort: effort } : {}) };
      const result = await readModel('', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      setState(result);
      dialog.current?.close();
    } catch (error) {
      setError(error.message);
    } finally { setSaving(false); }
  }

  async function resume() {
    setSaving(true);
    setError('');
    try {
      const result=await readModel('/resume', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:state.pause.id})});
      setState(result);
      dialog.current?.close();
    } catch (cause) { setError(cause.message); }
    finally { setSaving(false); }
  }

  useEffect(() => { onState?.(state); }, [state, onState]);
  if (!state?.available && !state?.pause) return null;
  const current = state.selection;
  const missing = current && !loading && !partial && !error && !findModel(groups,routeKey(current.provider,current.model));
  const warning = ({
    QUOTA_EXCEEDED:tr('当前模型额度不足，请补充额度或切换模型。'),
    AUTHENTICATION_ERROR:tr('模型鉴权失败，请在 DSH 检查密钥或重新登录。'),
    PERMISSION_DENIED:tr('模型访问被拒绝，请检查权限或切换模型。'),
    MODEL_NOT_FOUND:missing ? tr('当前模型已不在可用列表，请重新选择。') :
      tr('上次实际调用未找到模型。请核对 DSH 中的模型配置，或选择其他模型。'),
    RATE_LIMIT:tr('模型服务正在限流，请稍后重试或切换模型。'),
  })[missing?'MODEL_NOT_FOUND':state.issue];
  return <>
    <button ref={buttonRef} type="button" className="workbench-model-button industry-top-compact" aria-label={tr("选择模型")} aria-haspopup="dialog" title={current ? tr`当前工作台模型：${current.name}` : tr('请选择模型')} onClick={() => {
      dialog.current.showModal();
      void loadChoices();
    }}><Cpu size={14} aria-hidden="true"/><span className="industry-top-label">{current ? current.name : tr('请选择模型')}</span></button>
    <dialog ref={dialog} onKeyDown={event=>event.stopPropagation()} className="workbench-model-dialog" aria-labelledby="workbench-model-title" onCancel={event => { if (saving) event.preventDefault(); }} onClose={() => pendingLoad.current?.abort()}>
      <form onSubmit={save}>
        <h2 id="workbench-model-title">{tr("选择模型")}</h2>
        <p>{tr("工作台会话及其上下文压缩均使用所选模型和推理等级。进行中的轮次沿用启动时的设置。")}</p>
        <p>{tr("切换模型后，今天因模型配置或额度问题暂停、且尚未保存的报告会自动重试一次。")}</p>
        <p>{tr('保存设置只确认模型在列表中。首次实际调用时才能确认授权和额度。')}</p>
        {!loading && <ModelPause state={state} pending={saving} onResume={resume}/>}
        {!loading && !state.pause && warning && <p role="alert" className="form-error">{warning}</p>}
        {current && <p>{tr("当前工作台模型：")}<strong>{current.name}</strong></p>}
        {loading ? <p role="status">{tr("正在读取 DSH 模型列表…")}</p> : <>
          {partial && <p role="status">{tr("部分模型服务暂不可用，仍可选择已加载的模型。")}</p>}
          {state.available && (groups.length > 0 ? <label>{tr("模型")}<select value={choice} onChange={event => {
            setChoice(event.target.value);
            setEffort('');
          }} disabled={saving}>
            <option value="" disabled>{tr("请选择模型")}</option>
            {groups.map(group => <optgroup key={group.id} label={group.name}>{group.models.map(model => <option key={model.id} value={routeKey(group.id, model.id)}>{model.name}</option>)}</optgroup>)}
          </select></label> : !error && <p>{tr("没有可用模型，请先在 DSH 的模型设置中配置。")}</p>)}
          {efforts.length > 0 && <label>{tr("推理等级")}<select value={effort} onChange={event => setEffort(event.target.value)} disabled={saving}>
            <option value="">{tr("模型默认")}</option>
            {efforts.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select></label>}
        </>}
        {error && <p role="alert">{displayError(error)}</p>}
        <div className="workbench-model-actions">
          {(partial || error || !groups.length) && !loading && <button type="button" onClick={loadChoices} disabled={saving}>{tr("重新加载")}</button>}
          <button type="button" onClick={() => dialog.current.close()} disabled={saving}>{tr("取消")}</button>
          {state.available && <button type="submit" className="workbench-model-apply" disabled={!choice || loading || saving}>{saving ? tr('正在应用…') : tr('应用模型')}</button>}
        </div>
      </form>
    </dialog>
  </>;
}
