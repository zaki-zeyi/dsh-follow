import React, { useEffect, useRef, useState } from 'react';
import { MessageCircle } from 'lucide-react';

const states = {
  unavailable: '当前环境暂不支持微信推送。',
  unbound: '尚未绑定个人微信。',
  waiting_message: '已绑定。请在微信中向机器人发送一条消息，以激活推送。',
  ready: '微信推送已启用。',
  offline: '微信机器人离线，暂时无法推送。',
  expired: '微信绑定已过期，请先停用，再重新绑定。',
  error: '微信推送出现异常。如需重新绑定，请先停用。',
};
const flowStates = {
  waiting: '请使用个人微信扫描二维码。',
  scanned: '已扫码，请在微信中确认；绑定后向机器人发送一条消息以激活推送。',
  verification: '请输入微信显示的验证码。',
  expired: '绑定二维码已过期，请重新获取。',
  failed: '扫码绑定失败，请重新获取二维码。',
};

async function request(signal, path = '', method = 'GET', body) {
  const response = await fetch('/api/wechat' + path, {
    signal, method, cache: 'no-store',
    ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error();
  const result = await response.json();
  if (!Object.hasOwn(states, result?.state) ||
      (result.flow && (typeof result.flow.id !== 'string' || !Object.hasOwn(flowStates, result.flow.state)))) throw new Error();
  return result;
}

export function WeChatSettings() {
  const [snapshot, setSnapshot] = useState(null);
  const [busy, setBusy] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const [actionFailed, setActionFailed] = useState(false);
  const activity = useRef(null);

  useEffect(() => {
    const session = { schedule: () => { session.timer = setTimeout(poll, 2000); } };
    activity.current = session;
    async function poll() {
      const controller = session.controller = new AbortController();
      try {
        const next = await request(controller.signal);
        if (!controller.signal.aborted) { setSnapshot(next); setReadFailed(false); }
      } catch {
        if (!controller.signal.aborted) setReadFailed(true);
      } finally {
        if (!controller.signal.aborted) session.schedule();
      }
    }
    poll();
    return () => {
      clearTimeout(session.timer);
      session.controller?.abort();
      activity.current = null;
    };
  }, []);

  async function update(path, method, body) {
    const session = activity.current;
    if (!session || session.writing) return;
    // A slower poll must not overwrite the result of a user action.
    clearTimeout(session.timer);
    session.controller?.abort();
    const controller = session.controller = new AbortController();
    session.writing = true;
    setBusy(true);
    setActionFailed(false);
    try {
      const next = await request(controller.signal, path, method, body);
      if (!controller.signal.aborted) { setSnapshot(next); setReadFailed(false); }
    } catch {
      if (!controller.signal.aborted) setActionFailed(true);
    } finally {
      if (!controller.signal.aborted) { session.writing = false; setBusy(false); session.schedule(); }
    }
  }

  const state = snapshot?.state;
  const flow = state === 'unbound' ? snapshot.flow : null;
  const activeFlow = ['waiting', 'scanned', 'verification'].includes(flow?.state);
  const qr = flow?.state === 'waiting' && /^data:image\//i.test(flow.qr) ? flow.qr : null;

  return <section className="settings-card" aria-label="微信推送设置">
    <div className="settings-card-heading"><div><h2>微信推送</h2><p>仅向绑定的个人微信推送报告标题和链接，不发送报告正文。</p></div><MessageCircle size={22} aria-hidden="true"/></div>
    <p role="status">{busy ? '处理中…' : flowStates[flow?.state] ?? states[state] ?? (readFailed ? '微信推送状态未知。' : '正在读取微信推送状态…')}</p>
    {snapshot?.lastDelivery === 'sent' && <p>最近一次推送：已发送。</p>}
    {snapshot?.lastDelivery === 'failed' && <p>最近一次推送失败。可在微信中再给机器人发一条消息，已错过的通知不会补发。</p>}
    {(readFailed || actionFailed) && <p className="industry-error" role="alert">{actionFailed ? '操作未能完成，请稍后重试。' : '暂时无法读取微信推送状态，正在重试。'}</p>}
    {qr && <div className="binding-qr"><img src={qr} alt="个人微信绑定二维码"/></div>}
    {flow?.state === 'verification' && <form key={flow.id} className="binding-task-actions" onSubmit={event => {
      event.preventDefault();
      const code = new FormData(event.currentTarget).get('code');
      if (/^[0-9]{4,8}$/.test(code)) update('/verify', 'POST', { id: flow.id, code });
    }}>
      <input name="code" aria-label="微信验证码" placeholder="4–8 位验证码" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{4,8}" maxLength={8} size={14} required disabled={busy}/>
      <button type="submit" className="primary" disabled={busy}>提交验证码</button>
    </form>}
    <div className="binding-task-actions">
      {state === 'unbound' && !activeFlow && <button type="button" className="primary" disabled={busy || readFailed} onClick={() => update('/bind', 'POST', {})}>{flow ? '重新获取二维码' : '扫码绑定微信'}</button>}
      {activeFlow && <button type="button" className="secondary" disabled={busy} onClick={() => update('/cancel', 'POST', { id: flow.id })}>取消扫码</button>}
      {state && !['unavailable', 'unbound'].includes(state) && <button type="button" className="secondary" disabled={busy} onClick={() => update('', 'DELETE', {})}>停用微信推送</button>}
    </div>
  </section>;
}
