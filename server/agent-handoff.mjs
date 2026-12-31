import { verifyStoragePath } from './report-storage.mjs';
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
  // A selected folder replaces the built-in role, even outside the root.
  // Never send the default tree as a second candidate in this case.
  const directTopic = topic && locations[topic.topicId]?.token;
  const customTopics = (topic || topicDigest) && locations.topics?.token;
  const roles = [
    ...(topic || topicDigest ? (customTopics || directTopic ? [] : ['主题追踪']) : ['公司追踪','公司档案']),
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
      if (context.公司档案.文件夹ID) receipt.libraryFolderToken = context.公司档案.文件夹ID;
      if (library?.manifestUrl) receipt.manifestUrl = library.manifestUrl;
      if (industry) receipt.url = '首份公司档案链接';
    }
  }
  if (topic) {
    const daily = Boolean(topic.window);
    const path = directTopic ? [] : customTopics ? [current.name] : [current.rootName,current.name];
    if (daily) path.push(label('日报'));
    context.主题 = { 名称:topic.question, 存储位置:path,
      初始总报标题:topicTotalTitle(topic.question), 初始总报:topicTotalDocument(store,task).url,
      本期日报:daily ? store.setting(topicDailyDocumentKey(task))?.url : undefined, 时间范围:topic.window?.display };
    const parent = locations.topics?.token ?? current.topicsFolderToken ?? store.setting(topicRootKey(task,current.rootName))?.folderToken;
    const folder = locations[topic.topicId]?.token ?? current.folderToken;
    context.主题.上级目录ID = parent;
    context.主题.主题目录ID = folder;
    if (daily && topic.workflowVersion===468) {
      context.主题.日报目录ID = current.dailyFolderToken;
      context.主题.目录要求 = '复用本主题下的'+label('日报')+'子目录。回执只在 topicDailyFolderToken 填写日报目录 ID，直接使用已核验的值，不能填写主题目录或上级目录 ID。';
    }
    if (topic.workflowVersion === 468) {
      receipt.topicRootFolderToken = parent ?? '主题追踪目录ID';
      receipt.topicFolderToken = folder ?? '本主题目录ID';
      if (daily) receipt.topicDailyFolderToken = current.dailyFolderToken ?? '本主题日报目录ID';
      else context.主题.目录要求 = '回执只在 topicFolderToken 填写初始总报所在的主题目录 ID，直接使用已核验的值。';
    } else receipt.reportFolderToken = folder ?? '本主题目录ID';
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
    context.汇总 = { 存储位置:customTopics ? label(TOPIC_DIGEST_FOLDER) : label('主题追踪')+' / '+label(TOPIC_DIGEST_FOLDER), 上级目录ID:locations.topics?.token,
      日期:topicDigest.date, 日报:topicDigest.sources };
    receipt.reportFolderToken = '汇总目录ID';
  }
  context.飞书.同用途默认目录 = Object.fromEntries(roles.map(name => [name, folderAliases[name]]));
  if (customTopics || directTopic) {
    const destination = topic ? context.主题 : context.汇总;
    destination.存储起点 = directTopic ? '主题目录ID' : '上级目录ID';
    context.飞书.目录规则 = '用户指定的存储起点 ID 是唯一目标起点，允许在工作台根目录之外，文件夹名称不限。存储位置仅列出该 ID 下的相对子目录，空路径代表直接写入起点。根目录ID只用于工作台归属及回执 folderToken，禁止从根目录推导、查找或新建默认路径。仅在指定范围内核对并复用已有目录和文档，缺少子目录时才按相对路径创建，兼容同用途的中英文默认目录。不得改名、移动或重复创建。指定 ID 不可访问、子目录 ID 不符或结果不唯一时停止写入，不回退到其他位置。';
  } else context.飞书.目录规则 = '仅在当前根目录 ID 下存储。明确指定的独立文件夹只用于对应类别，禁止回退到其他位置。不得搜索整个云盘或使用其他根目录、历史任务中的目录、快捷方式。已有目录 ID 仅作线索，写入前逐层核对真实父目录和文档归属。仅在当前根目录直属或其公司追踪子目录内兼容同用途的中英文公司目录，兼容公司档案的旧名全量信息、全量信息库及其他资料的旧名内部资料。已有目录原地复用，不改名、不移动。无法确认唯一位置时停止写入。缺少目录才按本次存储位置新建。用户自定名称和主题原名保持不变。';
  context.飞书.写入 = '使用上述命令，目录用 drive +create-folder --folder-token 上级ID --name 名称，文档用 docs +create --parent-token 目录ID 或 docs +update --doc 文档链接，上传用 drive +upload --folder-token 目录ID。仅新建工作台根目录时省略上级ID。';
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

// Only propose a correction from the task's previously confirmed folder.
// Never probe a second path supplied by the Agent or infer an ID from spelling.
function topicParentCorrection(task,receipt,known) {
  if (!known) return;
  const daily = Boolean(task.topic.window);
  const field = daily ? 'topicDailyFolderToken' : 'topicFolderToken';
  const primary = receipt[field], alias = receipt.reportFolderToken;
  if (!primary || primary === alias) return;
  const target = daily ? known.dailyFolderToken : known.folderToken ?? task.feishuRoot.locations?.[task.topic.topicId]?.token;
  if (!target) return;
  // Older receipts must agree with the known folder in at least one field.
  if (alias ? target !== primary && target !== alias : primary === target) return;
  const ancestors = [receipt.folderToken,receipt.topicRootFolderToken];
  if (daily) ancestors.push(receipt.topicFolderToken);
  if (ancestors.includes(primary) || (alias && ancestors.includes(alias))) return;
  return {field,target};
}

function reportParent(task,receipt,check,known) {
  check.folderSource = receipt.reportFolderToken ? 'report' : 'other';
  if (task.topic?.workflowVersion !== 468) {
    return receipt.reportFolderToken ?? receipt.analysisFolderToken ?? receipt.libraryFolderToken ?? receipt.folderToken;
  }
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
  return target;
}

// Verification has no create, overwrite or delivery side effects.
export async function verifyHandoff(service, task, meta, receipt, signal, recheck = false, check = {}) {
  check.step='scope';
  checkScope(service,task,meta,receipt,check);
  const documents = service.queuedSaves?.documents;
  const known = task.topic?.workflowVersion === 468 && topicFolderRecord(service.store,task);
  const correction = documents && topicParentCorrection(task,receipt,known);
  // Keep the original receipt unchanged until the remote checks have succeeded.
  const proposed = correction ? {...receipt,[correction.field]:correction.target,reportFolderToken:undefined} : receipt;
  if (correction) checkScope(service,task,meta,proposed,check);
  const urls = new Map();
  if (task.industry && (!receipt.libraryFolderToken || (recheck && !receipt.manifestUrl) ||
    !receipt.companies?.some(c=>c.url===receipt.url))) throw new Error('缺少公司档案、索引或目录信息');
  if (task.topicDigest && !receipt.reportFolderToken) throw new Error('缺少汇总目录');
  check.step='directory';
  const parent = reportParent(task,proposed,check,known);
  urls.set(receipt.url,parent);
  for (const c of receipt.companies ?? []) {
    if (c.url === receipt.url && !task.industry) throw new Error('不能将公司档案当作其他报告交付');
    urls.set(c.url, receipt.libraryFolderToken);
  }
  if (receipt.minutesUrl === receipt.url) throw new Error('不能将会议纪要当作报告交付');
  if (receipt.minutesUrl) urls.set(receipt.minutesUrl,receipt.minutesFolderToken);
  if ([receipt.manifestUrl,receipt.analysisManifestUrl].includes(receipt.url))
    throw new Error('不能将索引当作报告交付');
  if (receipt.manifestUrl) urls.set(receipt.manifestUrl,receipt.libraryFolderToken);
  if (receipt.analysisManifestUrl) urls.set(receipt.analysisManifestUrl,receipt.analysisFolderToken);
  if (documents) {
    check.step='identity';
    async function verifyOwner() {
      const owner = await service.binding.requireBound(task.feishuApp,{allowDeferred:false});
      if ((correction && !owner.openId) || owner.verifyDeferred || (task.notificationRecipient && task.notificationRecipient !== owner.openId) ||
          (task.feishuApp?.ownerOpenId && task.feishuApp.ownerOpenId !== owner.openId) ||
          (task.feishuApp?.appId && task.feishuApp.appId !== owner.appId)) throw new ServiceError(409,'飞书身份与任务不一致');
      return owner.openId;
    }
    const originalOwner = await verifyOwner();
    const folders = new Map();
    const denied=error=>[401,403,428].includes(error.status) ||
      ['AUTH_EXPIRED','PERMISSION_DENIED','FEISHU_POLICY_RESTRICTED'].includes(error.diagnosticCause);
    async function confirmOwner() {
      signal?.throwIfAborted();
      checkScope(service,task,meta,receipt,check);
      check.step='identity';
      if (await verifyOwner() !== originalOwner) throw new ServiceError(409,'飞书身份与任务不一致');
      signal?.throwIfAborted();
      checkScope(service,task,meta,receipt,check);
    }
    async function readBack(operation) {
      const retryDelays = correction ? [1200,3000,6000] : [1200];
      for (;;) {
        try { return await operation(); }
        catch (error) {
          if (denied(error) || error.status===409 || error.diagnosticCause==='DIRECTORY_MISMATCH' ||
              error.diagnosticCause==='TRUNCATED' || check.directoryResult==='not_found' || signal?.aborted ||
              !retryDelays.length) throw error;
          if (correction) folders.clear();
          await (service.handoffDelay ?? delay)(retryDelays.shift(),undefined,{signal});
          await confirmOwner();
        }
      }
    }
    if (service.directories?.list) {
      check.step = 'directory';
      try { await readBack(() => verifyStoragePath(service, task, proposed, parent)); }
      catch (error) {
        if (error.diagnosticCause === 'DIRECTORY_MISMATCH') throw directoryMismatch(check,'root',error);
        throw error;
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
          const id = documentToken(url);
          const found = folders.get(parent).some(file => {
            if (!id) return false;
            if (file.shortcut_info || (file.type && !['doc','docx','wiki'].includes(file.type)) ||
                (file.parent_token && file.parent_token !== parent)) return false;
            return (file.token ?? documentToken(file.url)) === id;
          });
          if (found) break;
          folders.delete(parent);
          if (primary) { check.inFolder=false; check.directoryResult='not_found'; }
          const wait=waits.shift();
          if (!wait) {
            if (primary && correction) throw directoryMismatch(check,'report_parent',
              new Error('回执目录不一致，在已确认的专题目录中未找到原文档，请核对文档位置后手动重试'));
            throw new Error('在回执所列目录中未找到交付文档，请核对飞书链接');
          }
          await (service.handoffDelay ?? delay)(wait,undefined,{signal});
          check.directoryWait=(check.directoryWait??0)+wait;
          await confirmOwner();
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
    if (correction) {
      await confirmOwner();
      const latest = service.require(task.id);
      const current = topicFolderRecord(service.store,latest);
      if (topicParentCorrection(latest,receipt,current)?.target !== parent)
        throw directoryMismatch(check,'report_parent',new Error('专题目录已变化，请核对目录后手动重试'));
      reportParent(latest,proposed,check,current);
    }
  }
  signal?.throwIfAborted();
  check.step='scope';
  checkScope(service,task,meta,proposed,check);
  if (correction) {
    receipt[correction.field] = parent;
    check.directoryReason='report_parent';
    check.directoryCorrected=true;
  }
  if (task.topic?.workflowVersion === 468) receipt.reportFolderToken = parent;
}
