import { RepairButton } from './RepairButton.jsx';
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
  const feishuDetail = data?.feishuDetail ?? notification;
  const detail = feishu === 'failed' && feishuDetail;
  const feishuState = feishuDetail?.paused ? 'pending' : detail?.review ? 'unknown' : detail?.retryAt ? 'retrying' : feishu;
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
    <RetryDetail name="飞书" status={feishu} detail={feishuDetail}/>
    <RetryDetail name="微信" status={wechat} detail={data?.wechatDetail}/>
    {detail && !detail.paused && <FeishuFailure detail={detail} showReason={!notification?.error}/>}
    {data?.awaitingReply && <span className="wechat-reply-hint" role="status">微信暂时无法推送。请在微信私聊中给机器人发一条消息，工作台会自动尝试补发。</span>}
    {!error && (data?.unavailable || wechat === 'failed' || data?.awaitingReply ||
      (feishuState === 'failed' && notification?.status !== 'failed')) &&
      <RepairButton area="delivery" message={data?.unavailable ? '推送状态读取失败' : data?.awaitingReply ? '微信推送可能已达上限' :
        wechat === 'failed' ? data?.wechatDetail?.reason || '微信推送失败' : detail?.reason || detail?.error || '飞书推送失败'}/>}
    {error && <span role="alert">{error}<RepairButton area="delivery"/></span>}
  </div>;
}

function FeishuFailure({detail,showReason}) {
  const code = detail.code ?? detail.diagnostic?.code;
  const reason = detail.reason ?? detail.error;
  const parts = [];
  if (showReason && reason) parts.push(reason);
  if (code) parts.push(code);
  if (Number.isInteger(detail.retryCount)) parts.push('已自动补发 '+detail.retryCount+'/3 次');
  if (detail.retryCount >= 3 && !detail.review && !detail.retryAt) parts.push('已停止自动补发');
  if (detail.retryAt) {
    const time = new Date(detail.retryAt).toLocaleTimeString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false});
    parts.push('北京时间 '+time+(detail.review ? ' 核对送达结果' : ' 重试'));
  }
  if (detail.review === 'unknown' && !reason?.includes('核对')) parts.push('请先核对飞书聊天记录');
  return parts.length ? <span className="feishu-delivery-detail" role="status">{parts.join(' · ')}</span> : null;
}

const beijingTime = at => new Date(at).toLocaleTimeString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false});
const pausedText = {
  network:'等待网络恢复', authorization:'等待原账号重新授权', restart:'重启后等待核对原任务',
  reply:'请在微信私聊中回复机器人', binding:'请恢复原账号连接',
};

function RetryDetail({name,status,detail}) {
  if (!detail) return null;
  const {paused,retryCount = 0,retryAt} = detail;
  let text;
  if (paused) text = pausedText[paused]+'，等待期间不消耗次数';
  else if (status === 'sent' && retryCount) text = '已在第 '+retryCount+' 次补发后送达';
  else if (name === '微信' && status === 'retrying' && retryAt)
    text = '已自动补发 '+retryCount+'/3 次 · 北京时间 '+beijingTime(retryAt)+' 重试';
  else if (name === '微信' && status === 'failed' && retryCount >= 3) text = '已自动补发 3/3 次，已停止自动补发';
  if (!text) return null;
  return <span className="retry-detail" role="status" data-state={status === 'sent' ? 'sent' : 'retrying'}>{name}推送{text}</span>;
}

export function ReportRetry({task}) {
  const retry = task?.reportRetry;
  if (!retry) return null;
  const {state,attempts,nextAt} = retry;
  const count = '已自动重试 '+attempts+'/3 次';
  const messages = {
    model_auth:'自动重试已暂停，请检查 DSH 模型密钥或重新登录后重试',
    model_missing:'自动重试已暂停，请切换到可用模型。当天未保存的任务会尝试恢复',
    quota:'模型额度不足，请充值后手动重试，或切换模型恢复当天任务',
    exhausted:'自动重试 3/3 次后仍未完成，请手动重试',
    resuming:'正在恢复任务',
    running:'正在自动重试 '+attempts+'/3 次',
    recovered:attempts ? '第 '+attempts+' 次自动重试成功' : '已恢复完成',
    waiting:count+(nextAt ? ' · 预计北京时间 '+beijingTime(nextAt)+' 重试' : ''),
  };
  const expired = (state === 'waiting' || pausedText[state]) && retry.expiresAt &&
    Math.max(Date.now(),nextAt ?? 0) >= retry.expiresAt;
  const text = expired ? '已超出当日自动重试时段，请手动重试' : pausedText[state] ? pausedText[state]+' · '+count+'，等待期间不消耗次数' : messages[state];
  if (!text) return null;
  const blocked = expired || ['model_auth','model_missing','quota','exhausted'].includes(state);
  return <div className="report-retry" role="status" data-state={state}>报告{text}
    {blocked && !task.error && !task.retryable && !['failed','interrupted'].includes(task.status) &&
      <RepairButton area="workbench" message={'报告'+text}/>}
  </div>;
}
