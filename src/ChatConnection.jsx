import React, { useEffect, useState } from 'react';

const states = {
  connecting: '连接中', connected: '已连接', reconnecting: '重连中',
  listening: '监听已启动，连接待确认', authorization: '需重新授权', unknown: '暂时无法检查',
};
const reasons = {
  listener_startup: '监听启动超时或失败', listener_spawn: '监听启动失败',
  listener_permission: '缺少私聊权限', listener_missing: '消息订阅中断',
  listener_disconnected: '监听进程断开', disconnected: '飞书长连接断开',
  wechat_connect: '微信连接失败', wechat_poll: '微信收取消息失败',
  wechat_dispatch: '微信消息处理失败', timeout: '连接超时', expired: '登录已过期',
};
const clock = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});

export function ChatConnection({ value }) {
  if (!value) return null;
  const { state, reason, disconnectedAt, restoredAt, durationMs } = value;
  const label = /^ws_\d{4}$/.test(reason) ? '飞书长连接断开（' + reason.slice(3) + '）' : reasons[reason];
  return <section className="chat-connection" aria-label="消息连接">
    <div><strong>消息连接</strong><span role="status" data-state={state}>{states[state] ?? states.unknown}</span></div>
    {disconnectedAt && <small>最近断线 {clock.format(disconnectedAt)} · {label ?? '连接异常'}</small>}
    {restoredAt && <small>恢复时间 {clock.format(restoredAt)} · 耗时 {Math.ceil(durationMs / 1000)} 秒</small>}
  </section>;
}

export function FeishuConnection({ disconnected, missing }) {
  const [value, setValue] = useState(null);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer;
    async function refresh() {
      try {
        const response = await fetch('/api/feishu-binding/connection', {
          cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        });
        if (!response.ok) throw new Error();
        const current = await response.json();
        if (!signal.aborted) setValue(current);
      } catch { if (!signal.aborted) setValue({ state: 'unknown' }); }
      if (!signal.aborted) timer = setTimeout(refresh, 3000);
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, []);
  return <ChatConnection value={missing ? { ...value, state: 'authorization' } :
    value ?? { state: disconnected ? 'reconnecting' : 'connecting' }}/>;
}
