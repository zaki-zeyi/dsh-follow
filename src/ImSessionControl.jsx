import React, { useEffect, useState } from 'react';

export function ImSessionControl({ channel, disabled }) {
  const label = channel === 'wechat' ? '微信' : '飞书';
  const url = '/api/im-sessions/' + channel;
  const [session, setSession] = useState(null);
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [reload, refresh] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let timer;
    async function read() {
      const { signal } = controller;
      try {
        const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]) });
        if (!response.ok) throw new Error();
        const current = await response.json();
        if (signal.aborted) return;
        setSession(current);
        if (current.state === 'busy') timer = setTimeout(read, 2500);
      } catch {
        if (!signal.aborted) setSession({ state: 'unknown' });
      }
    }
    read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [url, reload]);

  async function reset() {
    setSaving(true);
    setError('');
    try {
      const response = await fetch(url + '/reset', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: session.revision, confirmed: true }), signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) {
        setError(response.status === 409 ? '会话状态已变化，请重新核对。' : '新建会话失败，请重试。');
        refresh(n => n + 1);
      } else {
        setSession({ state: 'reset' });
      }
    } catch {
      setError('未能确认切换结果，请重新打开绑定窗口查看。');
      refresh(n => n + 1);
    } finally {
      setSaving(false);
      setConfirming(false);
    }
  }

  if (!session || session.state === 'unavailable' || session.state === 'empty') return null;
  const busy = session.state === 'busy';
  const ready = session.state === 'ready' && Boolean(session.revision);
  return <section className="chat-connection" aria-label={label + '会话'}>
    <div><strong>{label}会话</strong>
      {session.state === 'unknown' && <button type="button" className="secondary" onClick={() => refresh(n => n + 1)}>重新检查会话</button>}
      {(ready || busy) && !confirming && <button type="button" className="secondary" disabled={disabled || busy}
        onClick={() => { setConfirming(true); setError(''); }}>新建会话</button>}
    </div>
    {busy && <small>正在处理消息，结束后可新建会话。</small>}
    {session.issue && <small role="status">上下文已满。{session.issue === 'summary_balance' && '压缩历史时模型服务提示余额不足。'}新建会话后可从空白上下文开始。</small>}
    {ready && confirming && <>
      <small>下一条{label}私聊将开启新会话，不带入旧对话。旧记录保留在 DSH，绑定和报告推送不变。待确认的操作将失效。</small>
      <div className="binding-task-actions">
        <button type="button" className="secondary" disabled={saving} onClick={() => setConfirming(false)}>取消</button>
        <button type="button" className="primary" disabled={disabled || saving} onClick={reset}>{saving ? '正在切换…' : '确认新建'}</button>
      </div>
    </>}
    {session.state === 'reset' && <small role="status">下一条{label}私聊将开启新会话。旧记录已保留。</small>}
    {error && <small role="alert">{error}</small>}
  </section>;
}
