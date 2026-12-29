import { tr, dateLocale } from './locale.mjs';
import React, { useEffect, useState } from 'react';

const states = () => ({
  degraded: tr('会话暂不可用，请重启工作台后重试'), connecting: tr('连接中'), connected: tr('已连接'), reconnecting: tr('重连中'),
  listening: tr('监听已启动，连接待确认'), authorization: tr('需重新授权'), unknown: tr('暂时无法检查'),
});
const reasons = () => ({
  listener_startup: tr('监听启动超时或失败'), listener_spawn: tr('监听启动失败'),
  listener_permission: tr('缺少私聊权限'), listener_missing: tr('消息订阅中断'),
  listener_disconnected: tr('监听进程断开'), disconnected: tr('飞书长连接断开'),
  wechat_connect: tr('微信连接失败'), wechat_poll: tr('微信收取消息失败'),
  wechat_dispatch: tr('微信消息处理失败'), timeout: tr('连接超时'), expired: tr('登录已过期'),
});
const clock = () => (new Intl.DateTimeFormat(dateLocale(), {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
}));

export function ChatConnection({ value }) {
  if (!value) return null;
  const { state, reason, disconnectedAt, restoredAt, durationMs } = value;
  const label = /^ws_\d{4}$/.test(reason) ? tr('飞书长连接断开（') + reason.slice(3) + '）' : reasons()[reason];
  return <section className="chat-connection" aria-label={tr("消息连接")}>
    <div><strong>{tr("消息连接")}</strong><span role="status" data-state={state}>{states()[state] ?? states().unknown}</span></div>
    {disconnectedAt && <small>{tr("最近断线 ")}{clock().format(disconnectedAt)} · {label ?? tr('连接异常')}</small>}
    {restoredAt && <small>{tr("恢复时间 ")}{clock().format(restoredAt)}{tr(" · 耗时 ")}{Math.ceil(durationMs / 1000)}{tr(" 秒")}</small>}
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
