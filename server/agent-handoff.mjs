import { defaultFolderName, folderAliases } from './default-folders.mjs';
import { materialFolderName, isDefaultMaterialDirectory, DEFAULT_MATERIAL_DIRECTORY } from './material-directory-names.mjs';
import { outputLanguage } from './report-language.mjs';
import { analysisGapPrompt, withIndexGaps } from './analysis-gaps.mjs';
import { coveragePrompt } from './report-coverage.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { parseAnalysisManifest } from './analysis.mjs';
import { parseLibraryManifest } from './industry.mjs';
import { cliFor } from './feishu-application.mjs';
import { topicRootKey, topicFolderRecord, topicTotalDocument, topicDailyDocumentKey, TOPIC_DIGEST_FOLDER } from './topics.mjs';
import { topicTotalTitle } from './topic-defaults.mjs';
import { documentToken } from './queued-save-documents.mjs';
import { assertDocumentAvailable } from './document-deletion-state.mjs';
import { ServiceError } from './service-error.mjs';

// Only send the selected task's public coordinates. Never serialize binding,
// terminal or library objects wholesale into host conversation history.
export function handoffContext(task, meta, store) {
  const root = task.feishuRoot, locations = root.locations ?? {};
  const { topic, briefing, internal, analysis, industry, topicDigest } = task;
  const label = name => defaultFolderName(name, task.reportLanguage);
  const roles = [
    ...(topic || topicDigest ? ['主题追踪'] : ['公司追踪','公司档案']),
    ...(topic?.window || briefing?.kind === 'daily' ? ['日报'] : []),
    ...(topicDigest ? [TOPIC_DIGEST_FOLDER] : []),
    ...(briefing?.kind === 'weekly' ? ['周报'] : []),
    ...(analysis ? ['友商分析'] : []),
    ...(internal ? [DEFAULT_MATERIAL_DIRECTORY,'原始资料','逐字稿','会议纪要'] : []),
  ];
  const companyPath = name => [label('公司追踪'), label(name)].join(' / ');
  const selection = industry ?? briefing ?? internal?.research ?? analysis;
  const library = task.industryLibrary ?? task.analysisSources;
  const folders = internal && task.internalFolders;
  const current = topic && topicFolderRecord(store, task);
  const company = { name:'公司名', url:'公司档案链接', dimensions:['维度'] };
  const receipt = { requestId:meta.deliveryRequestId, status:'published', folderToken:root.folderToken ?? '飞书根目录ID', url:'报告链接' };
  const context = {
    任务:task.direction, 数据源:task.sources, 本次执行:task.runs?.length, 已有报告:task.publication?.url || undefined,
    飞书:{ 身份:'已绑定的用户', 命令:cliFor(task.feishuApp, meta), 根目录:root.rootName,
      地址:root.folderUrl?.split(/[?#]/)[0], 根目录ID:root.folderToken },
    上次回执线索:task.previousDelivery,
    消息通知:'工作台验收通过后自动推送微信、飞书通知，并负责补发。',
  };
  if (selection) {
    context.公司档案 = { 目录:companyPath('公司档案'), 公司:selection.companies, 维度:selection.dimensions,
      文件夹ID:locations.library?.token ?? library?.folderToken, 公司索引:library?.manifestUrl,
      已有文档:library?.companies?.filter(c => selection.companies.includes(c.name)).map(({name,url}) => ({name,url})) };
    if (!analysis) {
      Object.assign(receipt, { libraryFolderToken:'公司档案目录ID', manifestUrl:'公司索引链接', companies:[company] });
      context.公司索引格式 = { companies:[{...company,updatedAt:'ISO 8601 时间'}] };
      if (library?.folderToken) receipt.libraryFolderToken = library.folderToken;
      if (library?.manifestUrl) receipt.manifestUrl = library.manifestUrl;
      if (industry) receipt.url = '首份公司档案链接';
    }
  }
  if (topic) {
    const daily = Boolean(topic.window);
    context.主题 = { 名称:topic.question, 存储位置:[current.rootName,current.name,...(daily?[label('日报')]:[])],
      初始总报标题:topicTotalTitle(topic.question), 初始总报:topicTotalDocument(store,task).url,
      本期日报:daily ? store.setting(topicDailyDocumentKey(task))?.url : undefined, 时间范围:topic.window?.display };
    const parent = locations.topics?.token ?? current.topicsFolderToken ?? store.setting(topicRootKey(task,current.rootName))?.folderToken;
    const folder = locations[topic.topicId]?.token ?? current.folderToken;
    context.主题.上级目录ID = parent;
    context.主题.主题目录ID = folder;
    if (daily && topic.workflowVersion===468) {
      context.主题.日报目录ID = current.dailyFolderToken;
      context.主题.目录要求 = '复用本主题下的'+label('日报')+'子目录。reportFolderToken 与 topicDailyFolderToken 必须相同，不能填写主题目录或上级目录 ID。';
    }
    if (topic.workflowVersion === 468) {
      receipt.topicRootFolderToken = parent ?? '主题追踪目录ID';
      receipt.topicFolderToken = folder ?? '本主题目录ID';
      if (daily) receipt.topicDailyFolderToken = current.dailyFolderToken ?? '本主题日报目录ID';
    }
    receipt.reportFolderToken = daily ? receipt.topicDailyFolderToken : folder ?? '本主题目录ID';
  }
  if (briefing) {
    context.报告 = { 存储位置:companyPath(briefing.kind==='daily'?'日报':'周报'), 时间范围:briefing.window.display };
    receipt.reportFolderToken = locations[briefing.kind]?.token ?? task.briefingLibrary?.folderToken ?? '报告目录ID';
  }
  if (internal) {
    const directory = internal.directoryName ?? DEFAULT_MATERIAL_DIRECTORY;
    context.原始资料 = { 来源:internal.source, 类型:internal.sourceType, 目录:materialFolderName(directory, task.reportLanguage),
      默认上级目录:isDefaultMaterialDirectory(directory) && !locations.internal ? label('公司追踪') : undefined,
      子目录:['原始资料', '逐字稿', '会议纪要'].map(label) };
    Object.assign(receipt, { materialFolderToken:locations.internal?.token ?? folders?.materialFolderToken ?? '资料目录ID',
      sourceFolderToken:folders?.sourceFolderToken ?? '原始资料目录ID', reportFolderToken:folders?.transcriptFolderToken ?? '逐字稿目录ID',
      minutesFolderToken:folders?.minutesFolderToken ?? '会议纪要目录ID', minutesUrl:'纪要链接', sourceTitle:'原始资料名' });
    if (internal.uploadEligible || internal.sourceType === 'url') receipt.sourceMaterialUrl = '原始资料链接';
    receipt.url = '逐字稿链接';
  }
  if (analysis) {
    context.存储位置 = companyPath('友商分析');
    receipt.analysisFolderToken = locations.analysis?.token ?? task.analysisIndex?.folderToken ?? '友商分析目录ID';
    receipt.analysisManifestUrl = task.analysisIndex?.manifestUrl ?? '分析报告索引链接';
    context.资料不足 = analysisGapPrompt + '报告索引和回执的 report 使用相同的两组字段。';
    receipt.report = { title:'报告标题', url:'报告链接', companies:analysis.companies, dimensions:analysis.dimensions, updatedAt:'ISO 8601 时间', insufficient:[], insufficientReasons:[] };
    context.分析报告索引格式 = { reports:[receipt.report] };
  }
  if (topicDigest) {
    context.汇总 = { 存储位置:label('主题追踪')+' / '+label(TOPIC_DIGEST_FOLDER), 上级目录ID:locations.topics?.token,
      日期:topicDigest.date, 日报:topicDigest.sources };
    receipt.reportFolderToken = '汇总目录ID';
  }
  context.飞书.同用途默认目录 = Object.fromEntries(roles.map(name => [name, folderAliases[name]]));
  context.飞书.目录规则 = '优先使用指定位置和已知目录 ID。核对当前父目录和旧位置中同用途的中英文目录，兼容公司档案的旧名全量信息、全量信息库及其他资料的旧名内部资料。已有目录原地复用，不改名、不移动。无法确认唯一位置时停止写入。缺少目录才按本次存储位置新建。用户自定名称和主题原名保持不变。';
  return { context, receipt };
}

export function handoffPrompt(task, meta, store) {
  const { context, receipt } = handoffContext(task,meta,store);
  const coverage = task.briefing || task.topic?.window ? coveragePrompt :
    task.industry || task.analysis ? '已保存文档即可使用 status="published"。资料有缺口时另填 partial=true，在正文中标注资料不足。已交付的资料缺口不要写入 error 字段。复用已有报告且无更新时另填 noUpdates=true，status 仍用 "published"。' :
      '无更新可标记 noUpdates，资料缺失可标记 partial。';
  return [task.prompt, ...outputLanguage(task),
    '【工作台背景】', JSON.stringify(context),
    '【完成通知】本轮结束前将默认任务的飞书交付结果通知工作台。回执状态只反映默认任务。用户额外要求由 Agent 在原对话中交付，不参与工作台验收。回执文件位置（JSON）',
    JSON.stringify(meta.deliveryPath), '本次回执示例（填写实际链接和目录 ID）', JSON.stringify(receipt),
    (task.briefing || task.internal ? '未涉及公司更新时 companies 为 []，可省略公司目录和索引。' : '') +
    'url 请直接复制本次已保存文档的飞书或 Lark HTTPS 原始链接，包含 /docx/、/docs/ 或 /wiki/ 与文档标识。不要填写目录、分享跳转页或 Markdown 链接，不拼接域名。' +
    '报告已交付时使用 status="published"。搜索失败、来源不可用或资料无法核实等质量问题只在报告正文中说明，不作为任务失败原因，也不在通知中另行提示。' +
    coverage +
    '失败回执包含相同 requestId、status="failed" 和 error。另填 failureStage（generation、feishu_write、receipt、unknown）和 failureReason（model、network、permission、invalid_document、storage、unknown），如实填写 reportGenerated 布尔值。无法判断则省略 reportGenerated。'
  ].join('\n\n');
}

function directoryMismatch(check, reason, error) {
  if (check) Object.assign(check,{directoryResult:'mismatch',directoryReason:reason});
  return Object.assign(error,{diagnosticCause:'DIRECTORY_MISMATCH'});
}

export function checkScope(service, task, meta, receipt, check) {
  const app = service.binding.applicationSnapshot?.() ?? {mode:'default'};
  const current = service.require(task.id);
  const root = service.feishuSettings(app);
  if (current.terminalId !== meta.id || meta.taskId !== task.id || current.nativeSessionId !== meta.sessionId ||
      receipt.requestId !== meta.deliveryRequestId || !receipt.folderToken ||
      ['mode','profile','appId','ownerOpenId'].some(k=>task.feishuApp?.[k] !== app[k]) ||
      root.rootName !== task.feishuRoot.rootName)
    throw new ServiceError(409,'任务、飞书账号或目标目录已变化，请核对本次交付');
  if ((root.folderToken && root.folderToken !== receipt.folderToken) ||
      (task.feishuRoot.folderToken && task.feishuRoot.folderToken !== receipt.folderToken))
    throw directoryMismatch(check,'root',new ServiceError(409,'任务、飞书账号或目标目录已变化，请核对本次交付'));
  service.assertStorageLocation(task);
  assertDocumentAvailable(service,task);
  const locations = root.locations ?? {};
  const expected = { library:receipt.libraryFolderToken, analysis:receipt.analysisFolderToken,
    internal:receipt.materialFolderToken, topics:receipt.topicRootFolderToken,
    [task.topic?.topicId]:receipt.topicFolderToken, [task.briefing?.kind]:receipt.reportFolderToken };
  for (const [key,value] of Object.entries(expected)) {
    if (value && locations[key]?.token && locations[key].token !== value) throw directoryMismatch(check,'configured',new Error('交付目录与指定存储位置不一致'));
  }
  if (task.topicDigest) {
    service.topicDigest.assertTask(task);
    service.topicDigest.assertSources(task);
  }
}

function reportParent(service,task,receipt,check) {
  check.folderSource = receipt.reportFolderToken ? 'report' : 'other';
  if (task.topic?.workflowVersion !== 468) {
    return receipt.reportFolderToken ?? receipt.analysisFolderToken ?? receipt.libraryFolderToken ?? receipt.folderToken;
  }
  const known = topicFolderRecord(service.store, task);
  const daily = Boolean(task.topic.window);
  const target = daily ? receipt.topicDailyFolderToken : receipt.topicFolderToken;
  if (!receipt.reportFolderToken) check.folderSource = daily ? 'daily' : 'topic';
  if (!target || !receipt.topicFolderToken || !receipt.topicRootFolderToken) {
    check.directoryResult='missing';
    check.directoryReason=!receipt.topicRootFolderToken ? 'topic_root' : !receipt.topicFolderToken ? 'topic' : 'daily';
    throw new Error('专题交付缺少专题目录或日报目录');
  }
  const path=[receipt.folderToken,receipt.topicRootFolderToken,receipt.topicFolderToken];
  if (daily) path.push(target);
  const conflict = new Set(path).size !== path.length ? 'duplicate_level' :
    receipt.reportFolderToken && receipt.reportFolderToken !== target ? 'report_parent' :
    known.topicsFolderToken && known.topicsFolderToken !== receipt.topicRootFolderToken ? 'topic_root' :
    known.folderToken && known.folderToken !== receipt.topicFolderToken ? 'topic' :
    daily && known.dailyFolderToken && known.dailyFolderToken !== target ? 'daily' : undefined;
  if (conflict) throw directoryMismatch(check,conflict,new Error('报告必须保存到本专题对应目录，请核对目录后手动重试'));
  receipt.reportFolderToken = target;
  return target;
}

// Verification has no create, overwrite or delivery side effects.
export async function verifyHandoff(service, task, meta, receipt, signal, recheck = false, check = {}) {
  check.step='scope';
  checkScope(service,task,meta,receipt,check);
  const documents = service.queuedSaves?.documents;
  const urls = new Map();
  if (task.industry && (!receipt.libraryFolderToken || (recheck && !receipt.manifestUrl) ||
    !receipt.companies?.some(c=>c.url===receipt.url))) throw new Error('缺少公司档案、索引或目录信息');
  if (task.topicDigest && !receipt.reportFolderToken) throw new Error('缺少汇总目录');
  check.step='directory';
  urls.set(receipt.url,reportParent(service,task,receipt,check));
  for (const c of receipt.companies ?? []) {
    if (c.url === receipt.url && !task.industry) throw new Error('不能将公司档案当作其他报告交付');
    urls.set(c.url, receipt.libraryFolderToken);
  }
  if (receipt.minutesUrl) urls.set(receipt.minutesUrl,receipt.minutesFolderToken);
  if ([receipt.manifestUrl,receipt.analysisManifestUrl].includes(receipt.url))
    throw new Error('不能将索引当作报告交付');
  if (receipt.manifestUrl) urls.set(receipt.manifestUrl,receipt.libraryFolderToken);
  if (receipt.analysisManifestUrl) urls.set(receipt.analysisManifestUrl,receipt.analysisFolderToken);
  if (documents) {
    check.step='identity';
    async function verifyOwner() {
      const owner = await service.binding.requireBound(task.feishuApp,{allowDeferred:false});
      if (owner.verifyDeferred || (task.notificationRecipient && task.notificationRecipient !== owner.openId) ||
          (task.feishuApp?.ownerOpenId && task.feishuApp.ownerOpenId !== owner.openId) ||
          (task.feishuApp?.appId && task.feishuApp.appId !== owner.appId)) throw new ServiceError(409,'飞书身份与任务不一致');
      return owner.openId;
    }
    const originalOwner = await verifyOwner();
    const folders = new Map();
    const denied=error=>[401,403,428].includes(error.status) ||
      ['AUTH_EXPIRED','PERMISSION_DENIED','FEISHU_POLICY_RESTRICTED'].includes(error.diagnosticCause);
    async function readBack(operation) {
      try { return await operation(); }
      catch (error) {
        if (denied(error) || error.status===409 ||
            error.diagnosticCause === 'TRUNCATED' || check.directoryResult === 'not_found' || signal?.aborted) throw error;
        await delay(1200,undefined,{signal});
        checkScope(service,task,meta,receipt,check);
        return operation();
      }
    }
    async function verifyDocument(url,parent) {
      signal?.throwIfAborted();
      if (!parent) throw new Error('回执缺少文档所在目录');
      const primary=url===receipt.url;
      const waits = primary && documentToken(url) ? [2000,5000,10000,20000] : [];
      const content = await readBack(async () => {
        check.step=primary ? 'directory' : 'secondary';
        for (;;) {
          if (!folders.has(parent)) {
            if (primary) check.directoryReads=(check.directoryReads??0)+1;
            try { folders.set(parent,await documents.files(task.feishuApp,parent)); }
            catch (error) {
              if (primary) check.directoryResult=error.diagnosticCause==='TRUNCATED' ? 'truncated' :
                denied(error) ? 'denied' : 'query_failed';
              throw error;
            }
          }
          if (folders.get(parent).some(f=> (f.shortcut_info?.target_token ?? f.token ?? documentToken(f.url)) === documentToken(url))) break;
          folders.delete(parent);
          if (primary) { check.inFolder=false; check.directoryResult='not_found'; }
          const wait=waits.shift();
          if (!wait) throw new Error('在回执所列目录中未找到交付文档，请核对飞书链接');
          await (service.handoffDelay ?? delay)(wait,undefined,{signal});
          check.directoryWait=(check.directoryWait??0)+wait;
          signal?.throwIfAborted();
          checkScope(service,task,meta,receipt,check);
          check.step='identity';
          if (await verifyOwner() !== originalOwner) throw new ServiceError(409,'飞书身份与任务不一致');
          signal?.throwIfAborted();
          checkScope(service,task,meta,receipt,check);
          check.step='directory';
        }
        if (primary) { check.inFolder=true; check.directoryResult='matched'; check.step='read'; }
        signal?.throwIfAborted();
        checkScope(service,task,meta,receipt,check);
        const doc = await documents.read(task.feishuApp,url,'markdown');
        if (primary) { check.step='content'; check.nonempty=Boolean(doc.content.trim()); }
        if (!doc.content.trim()) throw new Error('交付的飞书文档为空');
        return doc.content;
      });
      if (!recheck && task.analysis && url === receipt.url && !receipt.report) {
        // Only after reading the non-empty report in the verified folder.
        receipt.report = {url, title:task.direction || '友商分析', updatedAt:meta.lastTurnCompletedAt,
          companies:task.analysis.companies, dimensions:task.analysis.dimensions, insufficient:[]};
      }
      if (url === receipt.manifestUrl) {
        const index = parseLibraryManifest(content);
        if (receipt.companies?.some(c=>!index.some(row=>row.name === c.name && row.url === c.url)))
          throw new Error('公司索引与交付链接不一致');
      }
      if (url === receipt.analysisManifestUrl) {
        const entry = parseAnalysisManifest(content).find(r => r.url === receipt.url);
        if (!entry) throw new Error('分析报告索引中未找到本次交付的报告');
        if (receipt.report) receipt.report = withIndexGaps(receipt.report, entry);
      }
    }
    for (const [url,parent] of urls) {
      // A secondary index or company sync cannot invalidate a verified report.
      // Never import an unchecked link, or relax historical recovery checks.
      try { await verifyDocument(url,parent); }
      catch (error) {
        signal?.throwIfAborted();
        if (recheck || task.internal || url === receipt.url || url === receipt.minutesUrl) throw error;
        checkScope(service,task,meta,receipt,check);
        receipt.partial = true;
        receipt.gapReason ??= 'sync_incomplete';
        if (url === receipt.analysisManifestUrl) delete receipt.analysisManifestUrl;
        else if (url === receipt.manifestUrl) delete receipt.manifestUrl;
        else if (receipt.companies?.some(c=>c.url===url)) {
          receipt.companies = receipt.companies.filter(c=>c.url!==url);
        } else throw error;
      }
    }
  }
  signal?.throwIfAborted();
  check.step='scope';
  checkScope(service,task,meta,receipt,check);
}
