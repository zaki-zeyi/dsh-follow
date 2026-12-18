import React, { useEffect, useState } from 'react';
import './report-delivery.css';

const labels = { skipped:'未推送', missing:'未推送（创建时无绑定记录）', none:'无记录', unused:'不适用', pending:'待发送', sending:'发送中', retrying:'待重试',
  failed:'发送失败', unknown:'待核对', confirmed:'已确认收到' };

async function request(path, body) {
  const response = await fetch('/api/'+path, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)});
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '无法读取推送状态');
  return result;
}

// All visible cards share a refresh, including multiple cards for the same document.
const listeners = new Map();
let timer, revision = 0;
function refresh(delay = 0) {
  clearTimeout(timer);
  const current = ++revision;
  if (!listeners.size) return;
  timer = setTimeout(async () => {
    const links = [...listeners.keys()];
    for (let i=0; i<links.length && current===revision; i+=20) {
      const urls = links.slice(i,i+20);
      try {
        const rows = await request('wechat/deliveries',{urls});
        if (revision !== current) return;
        for (const url of urls) listeners.get(url)?.forEach(fn => fn(rows.find(r=>r.link===url) ?? {}));
      } catch {
        if (revision === current) for (const url of urls) listeners.get(url)?.forEach(fn=>fn({unavailable:true}));
      }
    }
    if (revision === current) refresh(15000);
  },delay);
}

export function ReportDelivery({url, notification, label}) {
  const link = url?.split(/[?#]/)[0].replace(/\/$/,'');
  const [data,setData] = useState(), [busy,setBusy] = useState(false), [error,setError] = useState('');
  const [reviewing,setReviewing] = useState();
  useEffect(()=>{
    setData(undefined); setError(''); setReviewing(undefined);
    if (!link) return;
    const group = listeners.get(link) ?? new Set();
    group.add(setData); listeners.set(link,group); refresh();
    return () => {
      group.delete(setData);
      if (!group.size) listeners.delete(link);
      if (!listeners.size) refresh();
    };
  },[link]);
  if (!link) return null;
  const wechat = data?.wechat, feishu = data?.feishu ?? notification?.status;
  const detail = feishu === 'failed' && (data?.feishuDetail ?? notification);
  const feishuState = detail?.review ? 'unknown' : detail?.retryAt ? 'retrying' : feishu;
  const bothSent = !label && feishuState === 'sent' && wechat === 'sent';
  const sentLabel = label ? '已发送' : '已推送';
  const statusSpace = label ? '' : ' ';
  const missing = wechat === 'missing';
  const review = missing || ['skipped','unknown','failed'].includes(wechat);
  async function notifyFeishu() {
    setBusy(true); setError('');
    try {
      const result = await request('notifications/feishu-document',{id:data.feishuTaskId,url:link});
      if (!result.ok) setError(result.error || '飞书通知发送失败');
    } catch (cause) { setError(cause.message); }
    finally { setBusy(false); refresh(); }
  }
  async function resolve(action) {
    setReviewing(undefined);
    setBusy(true); setError('');
    try { await request('wechat/review',{url:link,version:data.version,action}); }
    catch (cause) { setError(cause.message); }
    finally { setBusy(false); refresh(); }
  }
  return <div className="report-delivery">
    {label && <strong>{label}：</strong>}
    {bothSent && <span data-state="sent">飞书已推送，微信已推送</span>}
    {!bothSent && <span data-state={feishuState}>飞书{feishuState==='sent' ? sentLabel : statusSpace+(labels[feishuState] ?? (data?.unavailable?'读取失败':'无记录'))}</span>}
    {data?.feishuTaskId && ['none','skipped','failed'].includes(feishu) &&
      <button type="button" disabled={busy} onClick={notifyFeishu}>补发飞书</button>}
    {!bothSent && <span data-state={wechat}>微信{wechat==='sent' ? sentLabel : statusSpace+(labels[wechat] ?? (data?.unavailable?'读取失败':data?'无记录':'查询中'))}
      {data?.code && wechat!=='confirmed' ? ' ('+data.code+')' : ''}</span>}
    {review && (reviewing && reviewing === data.version ? <>
      {missing && <span>原接收账号无法核实。确认将报告标题和链接发至当前微信「{data.recipientLabel || '当前用户'}」？</span>}
      <span>请核对微信聊天记录，重复补发会收到两条消息。</span>
      <button type="button" disabled={busy || !data.connected} onClick={()=>resolve('resend')}>未收到，确认补发</button>
      <button type="button" onClick={()=>setReviewing(undefined)}>取消</button>
    </> : <>
      {!missing && wechat !== 'skipped' && <button type="button" disabled={busy} onClick={()=>resolve('received')}>确认已收到</button>}
      <button type="button" disabled={busy || !data.connected} onClick={()=>setReviewing(data.version)}>补发微信</button>
      {!data.connected && <span>{missing ? '请先连接微信' : '需恢复原微信连接后补发'}</span>}
    </>)}
    {detail && <FeishuFailure detail={detail} showReason={!notification?.error}/>}
    {data?.awaitingReply && <span className="wechat-reply-hint" role="status">微信推送可能已达上限（微信规则：机器人连续发送10条后，需用户回复任意消息后，机器人才可以继续发送）。</span>}
    {error && <span role="alert">{error}</span>}
  </div>;
}

function FeishuFailure({detail,showReason}) {
  const code = detail.code ?? detail.diagnostic?.code;
  const reason = detail.reason ?? detail.error;
  const parts = [];
  if (showReason && reason) parts.push(reason);
  if (code) parts.push(code);
  if (Number.isInteger(detail.retryCount)) parts.push('已自动补发 '+detail.retryCount+'/3 次');
  if (detail.retryAt) {
    const time = new Date(detail.retryAt).toLocaleTimeString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false});
    parts.push('北京时间 '+time+(detail.review ? ' 核对送达结果' : ' 重试'));
  }
  if (detail.review === 'unknown' && !reason?.includes('核对')) parts.push('请先核对飞书聊天记录');
  return parts.length ? <span className="feishu-delivery-detail" role="status">{parts.join(' · ')}</span> : null;
}
