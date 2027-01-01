import { readFileSync } from 'node:fs';
import { parseAgentDelivery, feishuUrl } from './agent-delivery.mjs';
import { modelIssue } from './native-model-failure.mjs';

const aliases = {
  request_id:'requestId', folder_token:'folderToken', report_folder_token:'reportFolderToken',
  document_url:'url', topic_root_folder_token:'topicRootFolderToken', topic_folder_token:'topicFolderToken',
  library_folder_token:'libraryFolderToken', analysis_folder_token:'analysisFolderToken',
};

// Repair only presentation errors around one complete, unambiguous link. The
// raw authority and path are inspected before URL can normalize dot segments,
// backslashes, escape sequences or Unicode lookalikes.
function inspectUrl(raw) {
  if (typeof raw!=='string') return {urlIssue:'type'};
  if (raw.length>2000) return {urlIssue:'length'};
  const text=raw.trim();
  const wrap=/^\[(?![^\]]*https?:)[^\[\]\r\n]*\]\((https:\/\/[^\s()<>]+)\)$/i.exec(text) ??
    /^<(https:\/\/[^\s<>]+)>$/i.exec(text) ?? /^\x60(https:\/\/[^\s\x60]+)\x60$/i.exec(text) ??
    /^"(https:\/\/[^\s"]+)"$/i.exec(text) ?? /^“(https:\/\/[^\s“”]+)”$/i.exec(text);
  let link=wrap?.[1] ?? text;
  const parts=/^https:\/\/([^/?#]+)([^?#]*)([?#].*)?$/i.exec(link);
  if (!parts || /[\s\\<>"\x60\x00-\x1f\x7f]/.test(link) || /https?:\/\//i.test(link.slice(8)))
    return {urlIssue:'syntax'};
  const [,authority,path,tail='']=parts;
  if (authority.includes('@')) return {urlIssue:'host',urlDetail:'credentials'};
  if (authority.replace(/:443$/,'').includes(':')) return {urlIssue:'host',urlDetail:'port'};
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*(?:feishu\.cn|larksuite\.com)\.?(?::443)?$/i.test(authority))
    return {urlIssue:'host',urlDetail:'domain'};
  const host=authority.replace(/\.(?=:443$|$)/,'');
  const doc=/^\/{1,2}(docx|docs|wiki)\/{1,2}([a-zA-Z0-9_-]+)(\/{0,2})([。，、；,.]?)$/.exec(path);
  if (!doc || (doc[4] && tail)) {
    const urlDetail=/^\/(?:drive\/)?folder(?:\/|$)/i.test(path) ? 'folder' :
      /^\/(?:share|drive\/share)(?:\/|$)/i.test(path) ? 'share' :
      /^\/(?:docx|docs|wiki)\/?$/.test(path) ? 'no_token' : 'unsupported_path';
    return {urlIssue:'path',urlDetail};
  }
  const normalized='/'+doc[1]+'/'+doc[2]+(doc[3]?'/':'');
  link=link.slice(0,8)+host+normalized+tail;
  if (!feishuUrl(link)) return {urlIssue:'syntax'};
  if (host!==authority) return {urlIssue:'host',urlDetail:'trailing_dot',link};
  if (path!==normalized) return {urlIssue:'path',urlDetail:doc[4]?'punctuation':'extra_slash',link};
  if (link!==raw) return {urlIssue:wrap?'wrapper':'whitespace',link};
  return {};
}

function urlAdvice(result) {
  if (!result.urlIssue) return '';
  const hint=result.urlIssue==='host' ? '请从已生成文档的返回结果复制飞书或 Lark 原始地址，不要拼接域名或包含登录信息。' :
    result.urlDetail==='folder' ? '当前链接指向目录，请核对目录内已生成的报告。' :
    result.urlIssue==='path' ? '请提供含 /docx/、/docs/ 或 /wiki/ 和文档标识的原始文档地址，不使用分享跳转页。' : '';
  return hint+'url 只填写真实飞书文档的完整 HTTPS 链接，不要使用 Markdown、代码块或其他文字。';
}

function inspect(meta, task, readback) {
  let text;
  try { text = readFileSync(meta.deliveryPath,'utf8').trim(); }
  catch (e) { return {error:e.code === 'ENOENT' ? 'missing' : 'read_failed'}; }
  if (!text || text.length > 524288) return {error:'invalid_json'};
  const fenced = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  let value, repaired = !!fenced;
  try { value = JSON.parse(fenced?.[1] ?? text); }
  catch { return {error:'invalid_json'}; }
  // Some agents double-encode the complete JSON object. Never extract a fragment
  // from surrounding prose or infer the target account, directory or document.
  if (typeof value==='string' && value.trim().startsWith('{')) {
    try { value=JSON.parse(value); repaired=true; }
    catch { return {error:'invalid_format',format:'encoded_json'}; }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {error:'invalid_format',format:'not_object'};
  for (const [alias,key] of Object.entries(aliases)) {
    if (!Object.hasOwn(value,alias)) continue;
    if (Object.hasOwn(value,key) && value[key] !== value[alias])
      return {error:key === 'requestId' ? 'request_mismatch' : 'field_conflict', stop:true};
    value[key] = value[alias];
    repaired = true;
  }
  for (const key of ['partial','noUpdates','gapReason','sourceTitle']) {
    if (value[key] === null) {
      delete value[key];
      repaired = true;
    }
  }
  if (value.requestId && value.requestId !== meta.deliveryRequestId)
    return {error:'request_mismatch',stop:true};
  if (value.folderToken && meta.targetFolderToken && value.folderToken !== meta.targetFolderToken)
    return {error:'folder_mismatch',stop:true};
  if (value.status === 'failed' || value.status === 'awaiting_authorization')
    return {error:'agent_failed',stop:true,agent:value.requestId ? value : undefined,message:value.requestId && typeof value.error === 'string' && value.error.slice(0,500)};
  const missing=['requestId','folderToken','url'].find(key=>!value[key]);
  if (missing) return {error:'missing_field',missing,...(missing==='url'?{urlIssue:'missing'}:{})};
  // These URLs participate in verifyHandoff's folder and content checks.
  const fields=[[value,'url']];
  if (task.analysis && value.report?.url != null) fields.push([value.report,'report']);
  if (task.industry && Array.isArray(value.companies) && value.companies.length<=60)
    for (const company of value.companies) if (company?.url != null) fields.push([company,'companies']);
  let correction;
  for (const [owner,field] of fields) {
    const {urlIssue,urlDetail,link}=inspectUrl(owner.url);
    if (link) {
      owner.url=link;
      correction ??= {urlIssue,urlDetail};
      repaired=true;
    } else if (urlIssue) return {error:'invalid_format',format:'schema',field,urlIssue,urlDetail};
  }
  if (task.analysis && value.report?.url && value.report.url!==value.url)
    return {error:'field_conflict',field:'report',stop:true};
  // Only a missing status can be inferred, and only behind mandatory remote verification.
  const candidate = !Object.hasOwn(value,'status') && !value.error;
  if (candidate && readback) value.status = 'published';
  if (!value.status) return {error:'missing_field',missing:'status'};
  try {
    const receipt = parseAgentDelivery(JSON.stringify(value), task);
    if (receipt.status !== 'published') return {error:'incomplete'};
    if (receipt.report && !receipt.analysisFolderToken) return {error:'missing_field',missing:'analysisFolderToken'};
    if (task.topicDigest && !receipt.reportFolderToken) return {error:'missing_field',missing:'reportFolderToken'};
    if (task.industry && !receipt.libraryFolderToken) return {error:'missing_field',missing:'libraryFolderToken'};
    if (task.industry && !receipt.companies?.some(c=>c.url===receipt.url)) return {error:'missing_field',missing:'companies'};
    return {receipt, repaired, candidate:candidate || !!correction,...correction};
  } catch (error) {
    const issue=error.issues?.[0];
    const field=issue?.path?.[0];
    return {error:'invalid_format',format:issue ? 'schema' : 'validation',
      field:Object.hasOwn(value,field) && ['url','status','requestId','folderToken','reportFolderToken','report','companies',
        'libraryFolderToken','topicFolderToken','topicRootFolderToken','noUpdates','partial','analysisFolderToken'].includes(field) ? field : 'other'};
  }
}

// A matching receipt on disk is enough to prevent a duplicate write, never
// enough to mark the task successful without normal ownership and document checks.
function sameDelivery(task,meta) {
  return meta?.agentHandoff && meta.id===task.terminalId && meta.sessionId===task.nativeSessionId &&
    meta.taskId===task.id && Boolean(meta.deliveryRequestId);
}

export const folderMismatchMessage='回执目录与目标目录不一致，已停止自动重试。请核对飞书中的报告和目标目录后再手动重试。';

export function hasMismatchedFolder(task,meta) {
  return sameDelivery(task,meta) && meta.receiptTrace?.last==='folder_mismatch';
}

export function hasTimedOutDelivery(task,meta) {
  if (!sameDelivery(task,meta) || !meta.receiptTrace?.timeout) return false;
  return meta.receiptTrace.timeout.receipt==='candidate' || Boolean(inspect(meta,task,false).receipt);
}

export async function waitHandoff(sessions, meta, {signal, timeoutMs, now, pause, beforeSupplement}) {
  const started = now(), deadline = started + timeoutMs;
  const trace = {count:0, wait:0, method:'none',step:'turn'};
  let originalResearch,observedTurn;
  function snapshot(state,at) {
    const live=sessions.turnTraces?.get(meta.id);
    const research=live ?? state.researchTrace;
    const age=value=>Number.isSafeInteger(value) && value>=started && value<=at ? at-value : undefined;
    trace.progress={stage:research?.activity,tool:research?.tool,toolState:research?.toolState,
      pending:research?.pendingTools,live:Boolean(live),modelAge:age(research?.lastModelAt),
      toolAge:age(research?.lastToolAt),idle:age(research?.progressAt),elapsed:at-started};
  }
  function current(turn) {
    signal.throwIfAborted();
    const task = sessions.store.get(meta.taskId), state = sessions.get(meta.id);
    if (state.lastTurnCompletedAt && ['cancelled','canceled','aborted'].includes(state.lastTurnReason))
      throw Object.assign(new Error('用户已取消本次调研'), {code:'USER_CANCELLED'});
    if (task?.status !== 'running' || task.terminalId !== meta.id || task.nativeSessionId !== meta.sessionId ||
        state.sessionId !== meta.sessionId || state.deliveryRequestId !== meta.deliveryRequestId ||
        (turn != null && (state.turnSequence !== turn || state.activity !== 'waiting_input' || state.lastTurnReason !== 'completed')))
      throw new Error('原会话状态已变化，停止自动补交');
    return {task,state};
  }
  try {
    while (now() < deadline) {
      const {task,state} = current();
      observedTurn=state.turnSequence;
      trace.step=trace.count?'supplement_wait':'turn';
      if (!state.lastTurnCompletedAt) {
        if (sessions.waitForTurn) await sessions.waitForTurn(meta.id, signal);
        else await pause(150,null,{signal});
        continue;
      }
      if (state.lastTurnReason !== 'completed' || state.activity !== 'waiting_input') {
        const issue = modelIssue(sessions.store,task,state);
        throw Object.assign(new Error(issue?.message ?? '原生会话执行失败，请查看会话详情'), {code:state.lastTurnErrorCode});
      }
      trace.completed=true;
      const start = now();
      let guarded = false;
      while (now() < deadline) {
        current(state.turnSequence);
        const elapsed = now() - start;
        trace.step='inspect';
        const result = inspect(meta,task,trace.count === 2 && elapsed >= 5000);
        if (result.urlIssue) { trace.urlIssue=result.urlIssue; trace.urlDetail=result.urlDetail; }
        if (result.receipt) {
          if (result.urlIssue) trace.urlNormalized=true;
          trace.method = result.candidate ? 'feishu_readback' : trace.count ? 'ai_resubmit' :
            result.repaired ? 'format_repair' : trace.error ? 'delayed_read' : 'none';
          if (result.repaired) trace.error ??= 'invalid_format';
          return {cloudDelivery:result.receipt, requireReadback:result.candidate};
        }
        if (result.error==='agent_failed') snapshot(state,now());
        trace.error ??= result.error;
        trace.last = result.error;
        if (result.missing) trace.missing=result.missing;
        if (result.format) trace.format=result.format;
        if (result.field) trace.invalidField=result.field;
        if (result.agent) {
          const {failureStage,failureReason,reportGenerated}=result.agent;
          trace.agentStage=['generation','feishu_write','receipt'].includes(failureStage) ? failureStage : 'unknown';
          trace.agentReason=['model','network','permission','invalid_document','storage'].includes(failureReason) ? failureReason : 'unknown';
          if (typeof reportGenerated==='boolean') trace.generated=reportGenerated;
        }
        // A returned folder is not proof that no document has been written.
        // Use the same hard stop as directory verification, across restarts.
        if (result.error==='folder_mismatch') throw Object.assign(
          new Error(folderMismatchMessage),
          {diagnosticCause:'DIRECTORY_MISMATCH'});
        if (result.stop) throw new Error(result.message || '回执与本次任务不符或交付已停止，请在原会话核对');
        if (elapsed < 5000) {
          const ms = Math.max(0,Math.min(500,5000-elapsed,deadline-now()));
          await pause(ms,null,{signal});
          trace.wait += ms;
        } else if (trace.count >= 2 || !beforeSupplement) {
          throw new Error('本轮未交付有效的完成回执，请在原会话核对结果');
        } else if (!guarded) {
          trace.step='supplement_check';
          await beforeSupplement();
          guarded = true; // Read again after the asynchronous account check.
        } else {
          originalResearch ??= state.researchTrace;
          trace.step='supplement_send';
          trace.count++;
          await sessions.send(meta.id, '第'+trace.count+'次补交。只使用本会话已有调研结果，仅按原格式补写本次 JSON 回执到 '+
            JSON.stringify(meta.deliveryPath)+'，requestId 固定为 '+meta.deliveryRequestId+
            '。请先核对已生成的文档。提交单个 JSON 对象，不使用数组或双重编码。'+
            (result.missing ? '缺少字段 '+result.missing+'。' : result.field && result.field!=='other' ? '请核对字段 '+result.field+'。' : '')+
            urlAdvice(result)+
            '禁止重新检索、调研、创建或修改飞书文档、发送通知。已生成报告则填写真实目录和链接，未生成或不能确认则返回 failed 和 error，不猜测。');
          break;
        }
      }
    }
    const {state,task} = current();
    // A final poll can cross the deadline (e.g. after sleep). Never accept a
    // draft from a running, cancelled or superseded turn, or issue a new prompt.
    const result=inspect(meta,task,false);
    if (state.turnSequence===observedTurn && state.lastTurnCompletedAt && state.lastTurnReason==='completed' && state.activity==='waiting_input' &&
        result.receipt && JSON.stringify(result.receipt)!==state.turnInitialDeliveryKey) {
      trace.completed=true;
      trace.method='delayed_read';
      if (result.urlIssue) Object.assign(trace,{urlNormalized:true,urlIssue:result.urlIssue,urlDetail:result.urlDetail});
      return {cloudDelivery:result.receipt,requireReadback:result.candidate};
    }
    const at=now();
    snapshot(state,at);
    const research=sessions.turnTraces?.get(meta.id) ?? state.researchTrace;
    const last=research?.progressAt;
    const activityAt=research?.activityAt;
    const validActivity=Number.isSafeInteger(activityAt) && activityAt>=started && activityAt<=at;
    const observed=state.lastTurnCompletedAt || state.activity==='waiting_input' ? 'receipt' :
      validActivity ? research.activity : 'unknown';
    trace.timeout={observed,observedMs:validActivity && observed===research.activity ? at-activityAt : undefined,
      pendingTools:validActivity ? research.pendingTools : undefined,phase:trace.count?'supplement':state.lastTurnCompletedAt?'receipt':'turn',
      activity:state.activity,elapsed:at-started,limit:timeoutMs,
      idle:Number.isSafeInteger(last) && last>=started && last<=at ? at-last : undefined,
      receipt:result.receipt?'candidate':result.error==='missing'?'missing':result.error==='read_failed'?'unreadable':'invalid'};
    if (state.activity === 'working' && state.turnSequence===observedTurn) sessions.cancel(meta.id);
    throw Object.assign(new Error('调研超时仍未完成飞书交付，请在原会话核对后重试'),{code:'DELIVERY_TIMEOUT'});
  } finally {
    const latest = sessions.get(meta.id);
    if (latest?.deliveryRequestId === meta.deliveryRequestId && latest.sessionId === meta.sessionId) {
      latest.receiptTrace = trace;
      if (originalResearch) latest.researchTrace = originalResearch;
      sessions.store.saveTerminal(latest);
    }
  }
}
