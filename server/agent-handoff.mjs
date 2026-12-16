import { setTimeout as delay } from 'node:timers/promises';
import { lstatSync, realpathSync, openSync, readSync, closeSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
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
    本地交付目录:meta.outputDir,
    消息通知:'工作台验收通过后自动推送微信、飞书通知，并负责补发。',
  };
  if (selection) {
    context.公司档案 = { 目录:'公司追踪 / 公司档案', 公司:selection.companies, 维度:selection.dimensions,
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
    context.主题 = { 名称:topic.question, 存储位置:[current.rootName,current.name,...(daily?['日报']:[])],
      初始总报标题:topicTotalTitle(topic.question), 初始总报:topicTotalDocument(store,task).url,
      本期日报:daily ? store.setting(topicDailyDocumentKey(task))?.url : undefined, 时间范围:topic.window?.display };
    const parent = locations.topics?.token ?? current.topicsFolderToken ?? store.setting(topicRootKey(task,current.rootName))?.folderToken;
    const folder = locations[topic.topicId]?.token ?? current.folderToken;
    context.主题.上级目录ID = parent;
    context.主题.主题目录ID = folder;
    if (topic.workflowVersion === 468) {
      receipt.topicRootFolderToken = parent ?? '主题追踪目录ID';
      receipt.topicFolderToken = folder ?? '本主题目录ID';
      if (daily) receipt.topicDailyFolderToken = current.dailyFolderToken ?? '本主题日报目录ID';
    }
    receipt.reportFolderToken = daily ? receipt.topicDailyFolderToken : folder ?? '本主题目录ID';
  }
  if (briefing) {
    context.报告 = { 存储位置:'公司追踪 / '+(briefing.kind==='daily'?'日报':'周报'), 时间范围:briefing.window.display };
    receipt.reportFolderToken = locations[briefing.kind]?.token ?? task.briefingLibrary?.folderToken ?? '报告目录ID';
  }
  if (internal) {
    context.原始资料 = { 来源:internal.source, 类型:internal.sourceType, 目录:internal.directoryName };
    Object.assign(receipt, { materialFolderToken:locations.internal?.token ?? folders?.materialFolderToken ?? '资料目录ID',
      sourceFolderToken:folders?.sourceFolderToken ?? '原始资料目录ID', reportFolderToken:folders?.transcriptFolderToken ?? '逐字稿目录ID',
      minutesFolderToken:folders?.minutesFolderToken ?? '会议纪要目录ID', minutesUrl:'纪要链接', sourceTitle:'原始资料名' });
    if (internal.uploadEligible || internal.sourceType === 'url') receipt.sourceMaterialUrl = '原始资料链接';
    receipt.url = '逐字稿链接';
  }
  if (analysis) {
    context.存储位置 = '公司追踪 / 友商分析';
    receipt.analysisFolderToken = locations.analysis?.token ?? task.analysisIndex?.folderToken ?? '友商分析目录ID';
    receipt.analysisManifestUrl = task.analysisIndex?.manifestUrl ?? '分析报告索引链接';
    receipt.report = { title:'报告标题', url:'报告链接', companies:analysis.companies, dimensions:analysis.dimensions, updatedAt:'ISO 8601 时间', insufficient:[] };
    context.分析报告索引格式 = { reports:[receipt.report] };
  }
  if (topicDigest) {
    context.汇总 = { 存储位置:'主题追踪 / '+TOPIC_DIGEST_FOLDER, 上级目录ID:locations.topics?.token,
      日期:topicDigest.date, 日报:topicDigest.sources };
    receipt.reportFolderToken = '汇总目录ID';
  }
  return { context, receipt };
}

export function handoffPrompt(task, meta, store) {
  const { context, receipt } = handoffContext(task,meta,store);
  return [task.prompt, '【工作台背景】', JSON.stringify(context),
    '【完成通知】完成用户要求的全部交付后，将结果通知工作台验收和展示。回执文件位置（JSON）',
    JSON.stringify(meta.deliveryPath), '本次回执示例（填写实际链接和目录 ID）', JSON.stringify(receipt),
    '如有本地交付文件，files 为本地交付目录中的文件名数组。' +
    (task.briefing || task.internal ? '未涉及公司更新时 companies 为 []，可省略公司目录和索引。' : '') +
    '无更新可标记 noUpdates，资料缺失可标记 partial。失败回执包含相同 requestId、status="failed" 和 error。'
  ].join('\n\n');
}

export function localResults(meta, files = []) {
  return files.map(name => {
    const path = resolve(meta.outputDir, name);
    const invalid = () => new Error('本地交付文件缺失、为空或不在本次交付目录，请在原会话核对');
    try {
      const info = lstatSync(path);
      if (dirname(path) !== meta.outputDir || !info.isFile() || info.nlink !== 1 || !info.size ||
          realpathSync(meta.outputDir) !== resolve(realpathSync(meta.cwd), 'outputs-'+meta.deliveryRequestId)) throw invalid();
      if (/\.html?$/i.test(name)) {
        const fd = openSync(path,'r');
        try {
          const buffer = Buffer.alloc(8192);
          const size = readSync(fd,buffer,0,buffer.length,0);
          if (!/<(?:!doctype\s+html|html|head|body)\b/i.test(buffer.toString('utf8',0,size))) throw invalid();
        } finally { closeSync(fd); }
      }
      return { name, path, size:info.size };
    } catch { throw invalid(); }
  });
}

export function checkScope(service, task, meta, receipt) {
  const app = service.binding.applicationSnapshot?.() ?? {mode:'default'};
  const current = service.require(task.id);
  const root = service.feishuSettings(app);
  if (current.terminalId !== meta.id || meta.taskId !== task.id || current.nativeSessionId !== meta.sessionId ||
      receipt.requestId !== meta.deliveryRequestId || !receipt.folderToken ||
      ['mode','profile','appId','ownerOpenId'].some(k=>task.feishuApp?.[k] !== app[k]) ||
      root.rootName !== task.feishuRoot.rootName || (root.folderToken && root.folderToken !== receipt.folderToken) ||
      (task.feishuRoot.folderToken && task.feishuRoot.folderToken !== receipt.folderToken))
    throw new ServiceError(409,'任务、飞书账号或目标目录已变化，请核对本次交付');
  service.assertStorageLocation(task);
  assertDocumentAvailable(service,task);
  const locations = root.locations ?? {};
  const expected = { library:receipt.libraryFolderToken, analysis:receipt.analysisFolderToken,
    internal:receipt.materialFolderToken, topics:receipt.topicRootFolderToken,
    [task.topic?.topicId]:receipt.topicFolderToken, [task.briefing?.kind]:receipt.reportFolderToken };
  for (const [key,value] of Object.entries(expected)) {
    if (value && locations[key]?.token && locations[key].token !== value) throw new Error('交付目录与指定存储位置不一致');
  }
  if (task.topicDigest) {
    service.topicDigest.assertTask(task);
    service.topicDigest.assertSources(task);
  }
}

// Verification has no create, overwrite or retry side effects.
export async function verifyHandoff(service, task, meta, receipt, signal) {
  checkScope(service,task,meta,receipt);
  const documents = service.queuedSaves?.documents;
  const urls = new Map();
  if (task.industry && (!receipt.libraryFolderToken || !receipt.manifestUrl ||
    !receipt.companies?.some(c=>c.url===receipt.url))) throw new Error('缺少公司档案、索引或目录信息');
  if (task.topicDigest && !receipt.reportFolderToken) throw new Error('缺少汇总目录');
  urls.set(receipt.url, receipt.reportFolderToken ?? receipt.analysisFolderToken ?? receipt.libraryFolderToken ?? receipt.folderToken);
  for (const c of receipt.companies ?? []) urls.set(c.url, receipt.libraryFolderToken);
  if (receipt.minutesUrl) urls.set(receipt.minutesUrl,receipt.minutesFolderToken);
  if (receipt.manifestUrl) urls.set(receipt.manifestUrl,receipt.libraryFolderToken);
  if (receipt.analysisManifestUrl) urls.set(receipt.analysisManifestUrl,receipt.analysisFolderToken);
  if (documents) {
    const owner = await service.binding.requireBound(task.feishuApp,{allowDeferred:false});
    if (owner.verifyDeferred || (task.notificationRecipient && task.notificationRecipient !== owner.openId) ||
        (task.feishuApp?.ownerOpenId && task.feishuApp.ownerOpenId !== owner.openId) ||
        (task.feishuApp?.appId && task.feishuApp.appId !== owner.appId)) throw new Error('飞书身份与任务不一致');
    const folders = new Map();
    async function readBack(operation) {
      try { return await operation(); }
      catch (error) {
        if (error.status === 428 || error.status === 403 || error.status === 401) throw error;
        await delay(1200,undefined,{signal});
        checkScope(service,task,meta,receipt);
        return operation();
      }
    }
    for (const [url,parent] of urls) {
      signal?.throwIfAborted();
      if (!parent) throw new Error('回执缺少文档所在目录');
      const content = await readBack(async () => {
        if (!folders.has(parent)) folders.set(parent,await documents.files(task.feishuApp,parent));
        if (!folders.get(parent).some(f=> (f.shortcut_info?.target_token ?? f.token ?? documentToken(f.url)) === documentToken(url))) {
          folders.delete(parent);
          throw new Error('在回执所列目录中未找到交付文档，请核对飞书链接');
        }
        const doc = await documents.read(task.feishuApp,url,'markdown');
        if (!doc.content.trim()) throw new Error('交付的飞书文档为空');
        return doc.content;
      });
      if (url === receipt.manifestUrl) {
        const index = parseLibraryManifest(content);
        if (receipt.companies?.some(c=>!index.some(row=>row.name === c.name && row.url === c.url)))
          throw new Error('公司索引与交付链接不一致');
      }
      if (url === receipt.analysisManifestUrl && !parseAnalysisManifest(content).some(r=>r.url === receipt.url))
        throw new Error('分析报告索引中未找到本次交付的报告');
      if (task.topicDigest && url === receipt.url && task.topicDigest.sources.some(s=>!content.includes(s.url)))
        throw new Error('汇总文档缺少日报链接');
    }
  }
  signal?.throwIfAborted();
  checkScope(service,task,meta,receipt);
  const files = localResults(meta,receipt.files);
  // Validate explicit HTML deliverables only. Mentions of HTML as a research
  // topic, source format or negative instruction are not delivery requests.
  const requested = task.prompt.split(/[。！？；，,】\n]/).some(part =>
    !/(?:不要|无需|不必|不用|不需要|禁止|不生成|不输出)/.test(part) &&
    /(?:生成|导出|制作成?|保存为?|整理成|输出|提供|附上|做成|交付|给我|转换成).{0,16}?\bhtml?\b(?:\s*(?:文件|阅读版|查看版|网页|版本|格式|报告|页面|附件|方便)|\s*$)/i.test(part));
  if (requested && !files.some(f=>/\.html?$/i.test(f.name)))
    throw new Error('未收到要求的 HTML 文件，请在原会话补齐文件和完成回执');
  return files;
}
