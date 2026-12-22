import { notificationDelays as delays, waitReason } from './retry-policy.mjs';
import { notificationContext, notificationSent } from './notification-context.mjs';
import { notificationApplicationMatches, notificationFailure } from './notification-errors.mjs';
import { classifyFeishuError } from './feishu-monitor.mjs';
import { recordTrace } from './connection-trace.mjs';
import { assertDocumentAvailable } from './document-deletion-state.mjs';
import { documentAvailable } from './report-documents.mjs';
import { assertTopicAvailable } from './topics.mjs';


function failureInfo(error, sending) {
  const { diagnostic, message } = notificationFailure(error);
  const category = error?.killed || error?.name === 'TimeoutError' ? 'TIMEOUT' : classifyFeishuError(error);
  const transport = error?.cause?.code ?? error?.code;
  const native = typeof transport === 'string' && /^[A-Z][A-Z_0-9]{1,60}$/.test(transport) ? transport : undefined;
  const vendor = [error?.nativeCode,transport,error?.httpStatus].find(n=>/^\d{3,9}$/.test(String(n)));
  const code = diagnostic.code ?? (category === 'TIMEOUT' ? category : vendor ? String(vendor) : native ?? category);
  // Only an explicit rejection or a failure to establish a connection proves
  // the message was not accepted. A killed process may already have sent it.
  const rejected = diagnostic.action !== 'retry' || diagnostic.code || /^4\d\d$/.test(code) ||
    /\b(denied|rejected)\b/i.test(error?.message ?? '');
  const refused = /\b(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH)\b/.test(
    [transport,error?.message,error?.stderr].join(' '));
  const uncertain = sending && !refused && (category === 'TIMEOUT' ||
    (!rejected && !['CLI_NOT_FOUND','LOCAL_STORAGE_DENIED','LOCAL_KEY_UNAVAILABLE'].includes(category)));
  let reason = message;
  if (category === 'TIMEOUT') reason = sending ? '飞书发送超时' : '飞书账号校验超时';
  else if (category === 'NETWORK_ERROR' || refused) reason = refused ? '未能连接飞书' : '飞书连接中断';
  else if (uncertain) reason = '飞书未返回有效发送结果';
  else if (code === '429') reason = '飞书请求受到频率限制';
  else if (diagnostic.action === 'retry') reason = '飞书未能发送通知';
  return { diagnostic:{...diagnostic,code}, reason, uncertain };
}

// Each caller owns its existing durable record and single-flight lock. A retry
// changes only that record, never the publication, research or WeChat state.
export async function deliverFeishu(service, task, {
  previous, save, validate, text, links, key, currentUser = false, automatic = false,
  now = service.feishuRecovery?.now ?? Date.now,
}) {
  const { binding, store, feishuRecovery } = service;
  const timestamp = () => new Date(now()).toISOString();
  let retryCount = previous?.retryCount ?? 0;
  let context, sending = false, row = previous;
  const retryDue = automatic && previous?.status === 'failed' && previous.retryDue !== false;
  const metric = state => store?.telemetry?.retryStatus?.('feishu', key ?? task.id, task,
    {state,attempts:retryCount,manual:currentUser || (!automatic && previous?.status === 'failed')});
  function pause(reason) {
    retryCount = previous?.retryCount ?? 0;
    // A manual action on an unverified or exhausted delivery must not
    // silently re-arm automatic sending after the network returns.
    if (previous?.review === 'unknown' || (previous?.status === 'failed' &&
        previous.retryAt == null && retryCount >= delays.length)) return false;
    const auth = reason === 'authorization';
    const diagnostic = auth ? {action:'reauthorize_user',code:'USER_AUTH_UNAVAILABLE'} : {action:'retry',code:'NETWORK_ERROR'};
    // Keep the receipt and its original timestamp when an online check fails.
    save({...previous,status:'failed',retryCount,retryDue,paused:reason,
      retryAt:auth && !task.topicDigest ? now() : now()+15_000,diagnostic,
      error:auth ? '等待原飞书账号重新授权' : '等待网络恢复'});
    metric(reason);
    return false;
  }
  const trace = (event, details, level) => recordTrace(store,'feishu.notification.'+event,{
    taskId:task.topicDigest ? undefined : task.id, deliveryKey:key ?? task.id, appId:context?.application.appId ?? row?.appId, attempt:retryCount, automatic, ...details,
  },level);
  function sent(messageId, chatId, verified = false) {
    const notice = !key && notificationSent(task,context);
    const result = { status:'sent',recipient:row.recipient,appId:row.appId,idempotencyKey:row.idempotencyKey,
      attemptedAt:row.attemptedAt, sentAt:timestamp(), retryCount, messageId,
      ...(notice ? {notice} : {}), ...(verified ? {verified:true} : {}),
      ...(row.lastFailure ? {lastFailure:row.lastFailure} : {}) };
    save(result);
    metric('success');
    feishuRecovery?.receipts.remember(result,chatId);
    if (context.changed) trace('redirected',{previousAppId:context.previousAppId,status:'completed',phase:'bot_message'});
    trace('sent',{phase:verified ? 'bot_receipt' : 'bot_message',status:'completed'});
    return true;
  }
  function check() {
    const selected = binding.applicationSnapshot();
    if (service.closed || !notificationApplicationMatches(context.application,selected) ||
        context.application.profile !== selected?.profile ||
        (selected?.ownerOpenId && selected.ownerOpenId !== context.recipient)) {
      throw Object.assign(new Error('binding changed'), {code:'BINDING_CHANGED'});
    }
    validate();
  }
  const checking = previous?.review === 'checking';
  try {
    if (service.offline?.()) return pause('network');
    context = await notificationContext(service,task,{currentUser});
    const {recipient,application} = context;
    check();
    if (checking && !context.changed) {
      // A manual click during the grace period must not bypass verification.
      if (!automatic && previous.retryAt > now()) return false;
      let receipt;
      if (recipient === previous.recipient && application.appId === previous.appId) {
        try { receipt = await feishuRecovery?.receipts.find(binding,application,previous,links,now()); }
        catch (error) {
          const waiting = waitReason(error);
          if (waiting) return pause(waiting);
          trace('review_failed',{phase:'bot_receipt',code:classifyFeishuError(error)},'warn');
        }
      }
      check();
      if (receipt) return sent(receipt,undefined,true);
      if (receipt !== false || retryCount >= delays.length) {
        const unknown = receipt !== false;
        metric(unknown ? 'unknown' : 'exhausted');
        save({...previous, status:'failed', paused:undefined, retryAt:undefined, review:unknown ? 'unknown' : undefined,
          error:unknown ? '飞书送达结果待核对，请先查看机器人聊天记录，避免重复发送。' : '飞书未送达，自动补发次数已用完。'});
        return false;
      }
    }
    if (retryDue) {
      if (retryCount >= delays.length) return false;
      retryCount++;
    }
    row = { status:'sending',recipient,appId:application.appId,idempotencyKey:key ?? context.idempotencyKey,
      attemptedAt:timestamp(),retryCount,lastFailure:previous?.lastFailure };
    save(row);
    sending = true;
    const response = await binding.json(['im','+messages-send','--as','bot','--user-id',recipient,
      '--text',text(),'--idempotency-key',row.idempotencyKey],application);
    if (response?.ok !== true) throw Object.assign(new Error('unconfirmed notification'), {
      code:response?.error ? undefined : 'UNCONFIRMED', stderr:JSON.stringify(response) });
    return sent(response.data?.message_id ?? response.message_id,response.data?.chat_id);
  } catch (error) {
    const waiting = waitReason(error) ?? (!sending && ['NETWORK_ERROR','TIMEOUT'].includes(classifyFeishuError(error)) ? 'network' : undefined);
    if (waiting && !context?.changed) return pause(waiting);
    // A failed identity check must never turn an uncertain send into a blind retry.
    if (checking && !sending && automatic) {
      metric('unknown');
      save({...previous,review:'unknown',paused:undefined,retryAt:undefined,error:'飞书身份或会话无法核实，请先核对聊天记录。'});
      return false;
    }
    const {diagnostic, reason, uncertain} = failureInfo(error,sending);
    if (!sending && retryDue) retryCount = Math.min(delays.length,(previous.retryCount ?? 0)+1);
    const blocked = ['binding_changed','check_recipient','check_availability'].includes(diagnostic.action) ||
      context?.changed || error?.status === 409;
    const retryAt = !blocked && (uncertain || retryCount < delays.length)
      ? now() + (diagnostic.action === 'reauthorize_user' && retryCount === 0 ? 0 : delays[retryCount] ?? delays[0]) : undefined;
    const phase = sending ? 'bot_message' : 'notification_preflight';
    const lastFailure = {code:diagnostic.code,reason,phase,at:timestamp(),retryCount,retryAt};
    save({...row,status:'failed',paused:undefined,retryDue:undefined,error:reason,diagnostic,retryCount,retryAt,lastFailure,
      review:uncertain ? (retryAt ? 'checking' : 'unknown') : undefined});
    metric(uncertain ? 'unknown' : blocked ? 'stopped' : retryAt ? 'waiting' : 'exhausted');
    trace('failed',{code:diagnostic.code,phase,retryAt,status:uncertain ? 'unknown' : 'failed',
      ...(/^\d{3,9}$/.test(diagnostic.code) ? {nativeCode:diagnostic.code} : {})},'error');
    return false;
  }
}

export async function deliverPrimary(service,task,options,text,links,standalone = false) {
  function validate() {
    const current = service.require(task.id);
    if (current.status !== 'ready' || current.publication.status !== 'published' ||
        current.publication.url !== task.publication.url || current.publication.minutesUrl !== task.publication.minutesUrl ||
        (standalone && (task.notificationApp ?? task.feishuApp)?.profile !== service.binding.applicationSnapshot()?.profile)) {
      throw Object.assign(new Error('binding changed'), {code:'BINDING_CHANGED'});
    }
    if (options.automatic && links.some(url=>!documentAvailable(service,current,url))) {
      throw Object.assign(new Error('binding changed'), {code:'BINDING_CHANGED'});
    }
    assertDocumentAvailable(service,current);
    if (current.topic?.topicId) assertTopicAvailable(service,current.topic,current.feishuRoot,current.feishuApp);
  }
  await deliverFeishu(service,task,{
    ...options,previous:task.notification,validate,text,links,
    save(row) {
      const current = service.require(task.id);
      if (current.publication?.url !== task.publication.url || current.publication?.minutesUrl !== task.publication.minutesUrl) return;
      if (row.status === 'sent') {
        current.notificationRecipient = task.notificationRecipient;
        current.notificationApp = task.notificationApp;
      }
      current.notification = row;
      service.save(current);
      service.feishuRecovery?.track(task.id,undefined,row);
    },
  });
  return service.require(task.id);
}
