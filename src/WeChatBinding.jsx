import { tr } from './locale.mjs';
import { RepairButton } from './RepairButton.jsx';
import { ChatConnection } from './ChatConnection.jsx';
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MessageCircle } from 'lucide-react';
import { BindingDialog } from './ReleaseFeishuBinding.jsx';

const labels = () => ({
  unavailable: tr('请在 DSH 工作台中绑定微信。'),
  unbound: tr('尚未绑定个人微信。'),
  waiting_message: tr('已绑定微信。工作台会直接尝试推送新报告，微信要求回复时会提示你。'),
  ready: tr('已绑定微信，可以在微信里与 DSH Agent 对话。'),
  offline: tr('微信机器人暂时离线，正在重连。'),
  expired: tr('微信绑定已过期，请解绑后重新扫码。'),
  error: tr('微信绑定状态异常，请解绑后重新扫码。'),
});
const failures = () => ({
  request: tr('获取微信二维码失败，请重新获取。'),
  network: tr('连接微信服务失败，请检查网络或代理后重新获取二维码。'),
  rejected: tr('微信服务拒绝了二维码请求，请稍后重试。'),
  invalid: tr('微信返回的二维码链接无效，请重新获取。'),
  render: tr('二维码图片生成失败，请重新获取。'),
  login: tr('微信扫码状态确认失败，请重新获取二维码。'),
});
const phases = () => ({
  waiting: tr('使用个人微信扫描下方二维码。'),
  scanned: tr('已扫码，请在微信里确认绑定。'),
  verification: tr('请输入微信显示的验证码。'),
  expired: tr('二维码已过期，请重新获取。'),
  failed: tr('未能生成二维码，请重试。'),
});
const active = flow => ['waiting', 'scanned', 'verification'].includes(flow?.state);

async function request(signal, path = '', method = 'GET', data) {
  const response = await fetch('/api/wechat' + path, {
    method, cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(path === '/bind' ? 23_000 : 12_000)]),
    ...(data && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }),
  });
  if (!response.ok) throw new Error();
  return response.json();
}

export function WeChatBindingButton({ buttonRef, onBound, onDelivery }) {
  const [open, setOpen] = useState(false);
  const [resume,setResume]=useState(false);
  const entry=useRef('toolbar');
  const [name, setName] = useState('');
  useEffect(() => {
    if (open) { onDelivery?.(null); return; }
    const controller = new AbortController();
    const refresh = async () => {
      try {
        const result = await request(controller.signal);
        if (!controller.signal.aborted) {
          setName(result.userName || '');
          onDelivery?.(result.delivery);
        }
      } catch { /* Preserve the last known binding on a temporary outage. */ }
    };
    void refresh();
    const timer = setInterval(refresh, 30000);
    return () => { clearInterval(timer); controller.abort(); };
  }, [open,onDelivery]);
  useEffect(() => { onBound?.(Boolean(name)); }, [name, onBound]);
  const label = name ? tr('已绑定微信') : resume ? tr('继续绑定微信') : tr('绑定微信');
  return <><button ref={buttonRef} type="button" className="industry-top-compact" aria-label={label} aria-haspopup="dialog" title={name ? label + tr('，点击查看绑定信息') : tr('扫码绑定微信，接收报告通知并与助手私聊')} onClick={event => {
    entry.current=event.isTrusted?'toolbar':buttonRef?.current?.dataset.entry ?? 'shortcut';
    setOpen(true);
  }}>
    <MessageCircle size={14} aria-hidden="true"/><span className="industry-top-label">{label}</span>
  </button>{open && createPortal(<WeChatDialog entry={entry.current} resume={resume} setName={setName} onClose={cancelled => { setResume(cancelled===true);setOpen(false); }}/>, document.body)}</>;
}

function WeChatQr({ flow }) {
  const [failed, setFailed] = useState(false);
  const label = tr('个人微信绑定二维码');
  const imageReady = !failed && /^data:image\/(?:png|svg\+xml);base64,/.test(flow.qr);
  const bits = flow.modules;
  const size = Math.sqrt(bits?.length);
  const valid = typeof bits === 'string' && Number.isInteger(size) && size >= 21 && size <= 177 &&
    size % 4 === 1 && /^[01]+$/.test(bits);
  const reported = useRef(false);
  function report(result) {
    if (reported.current) return;
    reported.current = true;
    void request(new AbortController().signal, '/qr-render', 'POST', { id: flow.id, result }).catch(() => {});
  }
  useEffect(() => {
    if (!imageReady) report(valid ? 'modules' : 'failed');
  }, [imageReady,valid]);
  if (imageReady) {
    return <img src={flow.qr} alt={label} onLoad={() => report('image')} onError={() => setFailed(true)}/>;
  }
  if (!valid) {
    return <div role="alert">{tr("二维码未能加载，请取消扫码后重新获取。")}<RepairButton area="wechat"/></div>;
  }
  // Draw the same ticket without another image request. Leave four quiet modules on each edge.
  const side = size + 8;
  let path = '';
  for (let y = 0; y < size; y++) {
    const row = bits.slice(y * size, (y + 1) * size);
    for (const run of row.matchAll(/1+/g)) path += `M${run.index + 4} ${y + 4}h${run[0].length}v1H${run.index + 4}z`;
  }
  return <svg role="img" aria-label={label} width="220" height="220" style={{ maxWidth: '100%' }}
    viewBox={`0 0 ${side} ${side}`} shapeRendering="crispEdges">
    <rect width={side} height={side} fill="#fff"/><path d={path} fill="#000"/>
  </svg>;
}

function WeChatDialog({ onClose, setName, entry, resume }) {
  const [snapshot, setSnapshot] = useState(null), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [readFailed, setReadFailed] = useState(false);
  const activity = useRef(null);
  const guide=Boolean(snapshot?.guide && snapshot.state==='waiting_message' && !active(snapshot.flow) && !readFailed);
  useEffect(()=>{
    if (guide) void request(new AbortController().signal,'/guide','POST',{action:'shown'}).catch(()=>{});
  },[guide]);

  useEffect(() => {
    const session = activity.current = { schedule: () => { session.timer = setTimeout(poll, 1500); } };
    async function poll(initial = false) {
      const controller = session.controller = new AbortController();
      try {
        let state = await request(controller.signal);
        controller.signal.throwIfAborted();
        if (initial && state.state === 'unbound' && !state.userName && !active(state.flow)) {
          session.writing = true;
          setBusy(true);
          state = await request(controller.signal, '/bind', 'POST', {entry,reopened:resume});
        }
        if (!controller.signal.aborted) { setSnapshot(state); setName(state.userName || ''); setReadFailed(false); }
      } catch {
        if (!controller.signal.aborted) setReadFailed(true);
      } finally {
        if (!controller.signal.aborted) { session.writing = false; setBusy(false); session.schedule(); }
      }
    }
    void poll(true);
    return () => { clearTimeout(session.timer); session.controller?.abort(); activity.current = null; };
  }, []);

  async function update(path, method, data, close = false) {
    const session = activity.current;
    if (!session || session.writing) return;
    clearTimeout(session.timer);
    session.controller?.abort();
    const controller = session.controller = new AbortController();
    session.writing = true;
    setBusy(true);
    setError('');
    try {
      const state = await request(controller.signal, path, method, data);
      if (!controller.signal.aborted) { setSnapshot(state); setName(state.userName || ''); setReadFailed(false); if (close) onClose(!state.userName); }
    } catch {
      if (!controller.signal.aborted) setError(tr('微信绑定操作未完成，请重试。'));
    } finally {
      if (!controller.signal.aborted) { session.writing = false; setBusy(false); session.schedule(); }
    }
  }

  const state = snapshot?.state, flow = snapshot?.flow, pending = snapshot?.pendingReply;
  const waiting=snapshot?.delivery?.waitingReply>0 && !active(flow) && !readFailed;
  const rejected=snapshot?.delivery?.rejectedCount;
  const cancel = (close = false,method) => update('/cancel', 'POST', { id: flow.id, source:close?'dialog_close':'cancel_scan',method }, close);
  return <BindingDialog title={tr("绑定微信")} Icon={MessageCircle} closeLabel={tr("关闭微信绑定")} busy={busy} onClose={event => active(flow) ? cancel(true,event?.key==='Escape'?'escape':'button') : onClose()}>
    <p className="modal-intro">{tr("连接个人微信后，可与 DSH Agent 私聊，并接收新建报告的标题和链接。")}</p>
    <p role="status">{busy ? tr('正在处理微信绑定…') : failures()[flow?.reason] ?? phases()[flow?.state] ?? (waiting && state==='waiting_message' ? tr('微信已绑定，报告推送正在等待私聊消息。') : labels()[state]) ?? (readFailed ? tr('微信绑定状态未知。') : tr('正在读取微信绑定状态…'))}</p>
    {!error && !readFailed && flow?.state === 'failed' && <RepairButton area="wechat" message={failures()[flow.reason] || phases().failed}/>}
    {(error || readFailed) && <p className="form-error" role="alert">{error || tr('暂时无法读取微信绑定状态，正在重试。')}<RepairButton area="wechat"/></p>}
    {guide && <div className="binding-hint">
      <p>{tr('建议先在微信私聊中给机器人发一句「你好」，方便接收报告。跳过后仍会尝试推送。')}</p>
      <button type="button" className="secondary" disabled={busy} onClick={()=>{
        void request(new AbortController().signal,'/guide','POST',{action:'skipped'}).catch(()=>{});
        onClose();
      }}>{tr('暂时跳过')}</button>
    </div>}
    {snapshot?.delivery?.pending>0 && !active(flow) && <p role="status">
      {tr`共 ${snapshot.delivery.pending} 条待补发，其中 ${snapshot.delivery.waitingReply} 条等待私聊回复。`}
      {waiting && rejected>0 && rejected<snapshot.delivery.waitingReply &&
        tr`其中 ${rejected} 条被微信拒收，其余 ${snapshot.delivery.waitingReply-rejected} 条已暂缓发送。`}
      {snapshot.delivery.waitingAuthorization>0 ? tr('微信授权已过期，请用原账号重新扫码绑定。') : snapshot.delivery.waitingReply>0 ? tr('微信要求先回复。请用原绑定账号私聊机器人，待发送的报告将自动补发。') : tr('连接可用时会自动重试。')}
    </p>}
    {snapshot?.userName && !active(flow) && <p>{tr("已绑定微信：")}{snapshot.userName}</p>}
    {snapshot?.userName && active(flow) && <p>{tr("当前绑定微信为")}{snapshot.userName}{tr("，新账号确认前仍保留原绑定。")}</p>}
    {flow?.state === 'waiting' && <p className="modal-intro">
      {resume && !snapshot.userName && <strong>{tr('已为你刷新二维码，旧码已取消。')}</strong>}
      {tr('打开微信扫一扫，扫码后在手机上确认。')}
      {tr('请保持此窗口打开，关闭后本次扫码将取消。')}
      {flow.remainingSeconds>0 && tr`二维码剩余 ${flow.remainingSeconds} 秒。`}
    </p>}
    {flow?.state === 'waiting' && <div className="binding-qr"><WeChatQr key={flow.id} flow={flow}/></div>}
    {flow?.state === 'verification' && <form key={flow.id} className="binding-task-actions" onSubmit={event => {
      event.preventDefault();
      const code = new FormData(event.currentTarget).get('code');
      if (/^\d{4,8}$/.test(code)) void update('/verify', 'POST', { id: flow.id, code });
    }}>
      <input name="code" aria-label={tr("微信验证码")} placeholder={tr("4–8 位验证码")} inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{4,8}" maxLength={8} size={14} required disabled={busy}/>
      <button type="submit" className="primary" disabled={busy}>{tr("提交验证码")}</button>
    </form>}
    {snapshot?.connection && <ChatConnection value={readFailed ? { state: 'unknown' } : snapshot.connection}/>}
    {pending && !active(flow) && <p role="status">{tr("微信长回复共 ")}{pending.total}{tr(" 段，")}{pending.uncertain
        ? <>{tr("第 ")}{pending.sent + 1}{tr(" 段送达情况不确定。请核对微信聊天记录。如果没收到这一段，请回复「补发剩余 ")}{pending.sent}{tr("」。如果已收到，请回复「补发剩余 ")}{pending.sent + 1}」。</>
        : <>{tr("第 ")}{pending.sent + 1}{tr(" 段未发出。在微信私聊中回复「补发剩余」即可从该段继续。")}</>}
    </p>}
    {snapshot?.lastDelivery === 'sent' && <p>{tr("最近一次推送：已发送。")}</p>}
    {snapshot?.lastDelivery === 'failed' && <p>{tr("最近一次推送未确认送达。请在报告卡片查看重试状态或核对收件。")}</p>}
    <div className="modal-footer">
      {(state === 'unbound' || snapshot?.userName) && !active(flow) && <button type="button" className="primary" disabled={busy} onClick={() => update('/bind', 'POST', {entry:'dialog',reopened:!snapshot.userName,...(snapshot.userName?{rebind:true}:{})})}>{snapshot.userName ? tr('重新绑定') : tr('获取二维码')}</button>}
      {active(flow) && <button type="button" className="secondary" disabled={busy} onClick={() => cancel()}>{tr("取消扫码")}</button>}
      {state && !['unavailable', 'unbound'].includes(state) && <button type="button" className="secondary" disabled={busy} onClick={() => update('', 'DELETE', {})}>{tr("解绑微信")}</button>}
    </div>
  </BindingDialog>;
}
