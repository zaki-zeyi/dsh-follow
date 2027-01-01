import { reportAttempt } from './report-failure.mjs';
import { checkDriveAccess, driveScopeCode, libraryReadError } from './library-errors.mjs';
import { englishPrompt } from './report-language.mjs';
import { missedCompanyLinks } from './company-notification-recovery.mjs';
import { legacyGapReceipt } from './gap-recovery.mjs';
import { freshContinuation, isNativeRetry } from './native-progress.mjs';
import { verifyHandoff, checkScope } from './agent-handoff.mjs';
import { modelIssue, modelPause, pauseMessage } from './native-model-failure.mjs';
import { scheduledReport } from './scheduled-recovery.mjs';
import { locationKey } from './storage-locations.mjs';
import { isNewReport, newReceiptUrls } from './new-reports.mjs';
import { assertDocumentAvailable } from './document-deletion-state.mjs';
import { topicMetadata, upgradeFlatDaily, rememberTopic, assertTopicAvailable } from './topics.mjs';
import {CloudWrites} from './cloud-writes.mjs';
import { briefingInput, briefingKey } from './briefings.mjs';
import { RESEARCH_TIMEOUT_MS } from './cloud-research.mjs';
import { industryInputSchema, preferences, DEFAULT_COMPANIES, library, ensureLibraryScope, mergeCompanyDelivery } from './industry.mjs';
import { analysisInputSchema, analysisLibrary, mergeAnalysisDelivery, missingAnalysisSources } from './analysis.mjs';
import { EventEmitter } from 'node:events';
import { z } from 'zod';
import { folderSettings, folderCacheKey } from './feishu-folder.mjs';
import { documentScope } from './document-deletion-state.mjs';
import { DEFAULT_FEISHU_ROOT_NAME, LEGACY_FEISHU_ROOT_NAME, ENGLISH_FEISHU_ROOT_NAME, defaultFeishuRootName, RESEARCH_TIMEOUT_MINUTES } from './product.mjs';
import { internalFolderKey, internalMaterialMetadataSchema, normalizeInternalDelivery } from './internal-materials.mjs';
import { newId } from './store.mjs';
import { promptFor, reportSchema } from './report.mjs';
import { agentDeliverySchema, agentPublication } from './agent-delivery.mjs';
import { hasReportNotification, isStandaloneReport } from './briefing-notifications.mjs';
import { assertPrivateBriefingScope, verifyPrivateBriefingScope } from './feishu-private-reports.mjs';
import { ServiceError } from './service-error.mjs';

export const createSchema = z.object({ direction: z.string().trim().min(2, '调研方向至少填写两个字').max(200), sources: z.string().trim().min(1).max(2000).default('web'), prompt: z.string().trim().min(10).max(14000).optional(), topic: topicMetadata.optional(), industry: industryInputSchema.optional(), analysis: analysisInputSchema.optional(), briefing: briefingInput.extend({ window: z.object({start:z.string(),end:z.string(),display:z.string()}) }).optional(), internal: internalMaterialMetadataSchema.optional() }).refine(value => [value.topic,value.industry,value.analysis,value.briefing,value.internal].filter(Boolean).length <= 1, '任务不能同时包含公司调研和友商分析配置');
const creationPermit = Symbol('feishu-bound');
const defaultRootKey = app => 'feishu-default-root:' + documentScope({}, app);
const existingRootNames = [DEFAULT_FEISHU_ROOT_NAME, LEGACY_FEISHU_ROOT_NAME, ENGLISH_FEISHU_ROOT_NAME];
export { ServiceError } from './service-error.mjs';
export class ResearchService {
  constructor(store, researcher, publisher, { mode = 'demo' } = {}) {
    this.store = store; this.researcher = researcher; this.publisher = publisher; this.mode = mode; this.bus = new EventEmitter(); this.active = new Map(); this.queue = []; this.closed = false; this.cloudWrites=new CloudWrites(this);
  }
  require(id) { const t = this.store.get(id); if (!t) throw new ServiceError(404, '调研任务不存在'); return t; }
  event(id, type, data) { const e = this.store.event(id, type, data); this.bus.emit(id, e); return e; }
  save(task, error, interruption) {
    this.scheduledRecovery?.prepare(task,error,interruption);
    this.store.save(task,error,interruption);
    if (task.publication?.status==='published') this.lastCompletedStage='publish';
    else if (task.status==='ready' || task.stage==='report') this.lastCompletedStage='research';
    this.scheduledRecovery?.track(task);
    if (task.topic && !task.topic.window && this.topicSchedules) {
      const cancel=['user_cancel','session_cancel'].includes(interruption);
      if (cancel || (task.status==='ready' && task.publication?.status==='published')) {
        // The report and folder records must have committed before the schedule reads them.
        void Promise.resolve().then(()=>{
          if (cancel) return this.topicSchedules.cancelPendingReport?.(task);
          if (!this.closed) return this.topicSchedules.reportReady?.(task);
        }).catch(()=>{ /* The periodic recovery pass also checks pending plans. */ });
      }
    }
    this.event(task.id, 'state', { status: task.status, stage: task.stage, publication: task.publication.status });
  }
  feishuSettings(application = this.binding?.applicationSnapshot?.(), { language, preview = false } = {}) {
    const scope = {
      ...(application?.profile ? { applicationProfile: application.profile } : {}),
      ...(application?.ownerOpenId ? { applicationOwnerOpenId: application.ownerOpenId } : {}),
    };
    const configured = this.store.setting('feishu');
    const selected = configured?.rootName ?? this.store.setting(defaultRootKey(application));
    // Prefer an existing destination regardless of the UI language, including
    // unconfirmed creates and custom locations saved before the first report.
    for (const rootName of selected ? [selected] : existingRootNames) {
      const settings = { ...configured, rootName, ...scope };
      const cached = !settings.folderToken && this.store.setting(folderCacheKey(settings));
      if (cached?.folderToken) settings.folderToken = cached.folderToken;
      const locations = this.store.setting(locationKey(settings, application));
      if (locations && Object.keys(locations).length) return { ...settings, locations };
      if (selected || settings.folderToken || cached?.owner) return settings;
    }
    return { rootName: defaultFeishuRootName(language), ...scope, ...(preview ? { suggested: true } : {}) };
  }
  setFeishuSettings(input, language) { this.store.saveSetting('feishu', folderSettings(input, language)); return this.feishuSettings(); }
  async discoverFeishuRoot(app = this.binding?.applicationSnapshot?.(), bound) {
    if (!this.directories?.findDefaultRoot) return;
    const configured = this.store.setting('feishu');
    const selected = this.store.setting(defaultRootKey(app));
    const settings = this.feishuSettings(app);
    if (settings.folderToken || this.store.setting(folderCacheKey(settings))?.owner) return;
    let root;
    try {
      checkDriveAccess(bound ?? this.binding?.driveAccess?.(app));
      root=await this.directories.findDefaultRoot(app,configured?.rootName ?? selected);
    } catch(error) {
      const safe=libraryReadError(error,{listing:true});
      const missing=safe.code===driveScopeCode;
      this.store.telemetry?.rootCheck?.('discovery',missing?'scope_required':'failed');
      throw missing ? safe : error;
    }
    const currentApp = this.binding.applicationSnapshot();
    if (['mode', 'appId', 'profile', 'ownerOpenId'].some(field => currentApp?.[field] !== app?.[field]) ||
        selected !== this.store.setting(defaultRootKey(app)) ||
        JSON.stringify(configured) !== JSON.stringify(this.store.setting('feishu'))) {
      throw new ServiceError(409, '飞书账号、应用或根目录已变化，请重新读取');
    }
    this.store.telemetry?.rootCheck?.('discovery',root?.folderToken?'ready':'missing');
    if (root && !this.feishuSettings(app).folderToken) {
      this.store.saveSetting(folderCacheKey({ ...settings, rootName: root.rootName }), { folderToken: root.folderToken });
      if (!configured) this.briefingSchedules?.discoveredDefault?.(app,bound,root.folderToken);
      this.store.telemetry?.ready?.('root');
    }
  }
  prepareCloudRoot(task) {
    if (task.feishuRoot.folderToken) return;
    const current = this.feishuSettings(task.feishuApp ?? { mode: 'default' });
    if (current.rootName === task.feishuRoot.rootName && current.folderToken) { task.feishuRoot = { ...current }; return; }
    const key = folderCacheKey(task.feishuRoot), cached = this.store.setting(key);
    if (cached?.folderToken) { task.feishuRoot.folderToken = cached.folderToken; return; }
    if (cached?.owner && cached.owner !== task.id) throw new ServiceError(409, '目录创建结果尚待核对，请在“设置飞书根目录”提供已有文件夹链接后重试');
    task.feishuRoot.creationUncertain = Boolean(cached?.owner);
    if (!cached) this.store.saveSetting(key, { owner: task.id });
  }
  rememberCloudFolder(task, delivery) {
    if (!delivery.folderToken) return;
    if (task.feishuRoot.folderToken && delivery.folderToken !== task.feishuRoot.folderToken) throw new ServiceError(409, '交付目录与指定文件夹不一致，请在原会话核对');
    if (!task.feishuRoot.folderToken) this.store.telemetry?.rootCheck?.('receipt','ready',task);
    task.feishuRoot.folderToken = delivery.folderToken;
    delete task.feishuRoot.creationUncertain;
    if (!task.feishuRoot.folderUrl) this.store.saveSetting(folderCacheKey(task.feishuRoot), { folderToken: delivery.folderToken });
  }
  async createAuthorized(input, key, metadata = {}) {
    if (this.cloudOnly && !(key && this.store.request(key))) this.workbenchModels?.guard?.assertReady();
    const reportApp = this.cloudOnly && (input.industry || isStandaloneReport(input)) ? this.binding.applicationSnapshot?.() : undefined;
    const bound = this.cloudOnly ? await this.binding.requireBound(undefined, metadata.scheduled ? {allowDeferred:false,background:true} : undefined) : null;
    if (this.cloudOnly && metadata.requireDrive && !(key && this.store.request(key))) checkDriveAccess(bound);
    if (this.cloudOnly && !this.store.setting('feishu') && !(key && this.store.request(key))) await this.discoverFeishuRoot(undefined,bound);
    if (this.cloudOnly && input.analysis && !(key && this.store.request(key))) {
      const app = this.binding.applicationSnapshot?.();
      await ensureLibraryScope(this.store, this.feishuSettings(app), app);
    }
    if (reportApp && bound?.openId) {
      const selected = this.binding.applicationSnapshot?.();
      if ((reportApp.appId && bound.appId && reportApp.appId !== bound.appId) || (reportApp.ownerOpenId && reportApp.ownerOpenId !== bound.openId)
        || ['mode', 'appId', 'profile', 'ownerOpenId'].some(field => reportApp[field] !== selected?.[field])) {
        throw new ServiceError(409, '飞书账号或应用已变化，请重新启动');
      }
      metadata = { ...metadata, reportNotificationOwner: bound };
    }
    if (metadata.topicDigest && (this.topicDigest?.context().scope !== metadata.topicDigest.scope ||
      !bound?.openId || bound.openId !== metadata.digestOwner.openId || bound.appId !== metadata.digestOwner.appId)) {
      throw new ServiceError(409, '飞书账号或存储位置已变化，请重新打开汇总');
    }
    if (metadata.topicScheduleScope && (this.closed || this.topicSchedules.scope() !== metadata.topicScheduleScope ||
      !this.topicSchedules.get(input.topic.topicId).enabled)) {
      throw new ServiceError(409, '专题日报计划、飞书账号或存储位置已变化');
    }
    if (metadata.scheduled && bound?.verifyDeferred) throw new ServiceError(428, '请恢复飞书授权');
    if (metadata.scheduled && this.closed) throw new ServiceError(409, '工作台正在关闭');
    if (metadata.verifyPlan && !metadata.verifyPlan())
      throw new ServiceError(409, '日报或周报计划已暂停');
    metadata.onAuthorized?.(bound);
    const task = this.create(input, key, creationPermit, metadata);
    if ((task.briefing || task.internal || task.topic?.window) && !task.notificationRecipient && bound?.openId) {
      task.notificationRecipient = bound.openId;
      task.notificationApp = { ...task.feishuApp, ...(bound.appId ? { appId: bound.appId } : {}) };
      this.store.save(task);
    }
    return task;
  }
  create(input, key, permit, metadata = {}) {
    if (this.cloudOnly && permit !== creationPermit) throw new ServiceError(428, '请先绑定飞书再启动调研');
    const data = createSchema.parse(input); const serialized = JSON.stringify(data);
    assertTopicAvailable(this,data.topic);
    const prior = key && this.store.request(key);
    if (prior) {
      if (prior.input !== serialized) {
        // Workbench endpoints keep the submitted prompt inside the feature
        // metadata. When it was omitted, the outer prompt/title are generated
        // defaults and may change after an upgrade, not the caller's intent.
        const feature = metadata.replayGeneratedFeature;
        const previous = JSON.parse(prior.input);
        if (!feature || !data[feature] || !previous[feature] || data[feature].prompt !== undefined || previous[feature].prompt !== undefined ||
            JSON.stringify({ ...data, direction: previous.direction, prompt: previous.prompt }) !== prior.input) {
          throw new ServiceError(409, '该请求标识已用于不同的任务');
        }
      }
      return this.require(prior.task_id);
    }
    if (this.cloudOnly) this.workbenchModels?.guard?.assertReady();
    const id = newId(); const now = new Date().toISOString(); const application = this.binding?.applicationSnapshot?.() ?? { mode: 'default' };
    const root = this.feishuSettings(application, { language: metadata.reportLanguage });
    if (data.internal?.workflowVersion === 1534) data.internal.research = { companies: [...new Set([...DEFAULT_COMPANIES, ...library(this.store, root, application).companies.map(c => c.name)])], dimensions: preferences(this.store).dimensions };
    if (data.topic && !this.cloudOnly) throw new ServiceError(409, '专题追踪需要在 DSH 原生会话中运行，并将报告保存到飞书');
    if (data.analysis && !this.cloudOnly) throw new ServiceError(409, '友商分析需要在 DSH 原生会话中运行，并将报告保存到飞书');
    const sourceLibrary = data.analysis ? library(this.store, root, application) : null;
    if (data.analysis) {
      const missing = missingAnalysisSources(sourceLibrary, data.analysis.companies);
      if (missing.length) throw new ServiceError(409, `以下公司尚无公司档案报告：${missing.join('、')}，请先更新公司档案`);
    }
    const task = { id, topic: data.topic, industry: data.industry, analysis: data.analysis, analysisSources: sourceLibrary, analysisIndex: data.analysis ? analysisLibrary(this.store, root, application) : undefined, briefing: data.briefing, internal: data.internal, ...(metadata.topicDigest ? { topicDigest: metadata.topicDigest } : {}), ...(metadata.scheduled ? { scheduled: metadata.scheduled } : {}), feishuApp: application, cloudOnly: Boolean(this.cloudOnly), feishuRoot: root, autoUpload: this.researcher.transport === 'dsh-native' && this.publisher.kind === 'agent', ai: this.researcher.transport === 'dsh-native' ? { agent: 'dsh-native', configuration: 'host' } : this.aiSettings?.snapshot() ?? { agent: 'codex' }, direction: data.direction, sources: data.sources, prompt: data.prompt ?? promptFor(data.direction, data.sources, root.rootName, root.folderUrl), mode: this.mode, terminalMode: this.researcher.transport === 'pty', nativeSession: this.researcher.transport === 'dsh-native', status: 'queued', stage: 'queued', createdAt: now, updatedAt: now, runs: [], reports: [], report: null, draft: '', error: null, publication: { ...(this.publisher.kind === 'agent' ? { owner: 'agent' } : {}), target: this.publisher.kind === 'agent' ? 'feishu' : this.publisher.kind ?? (this.mode === 'demo' ? 'demo' : 'feishu'), status: 'pending', documentId: null, url: null, writtenBlocks: 0 } };
    if (metadata.reportLanguage === 'en') {
      task.reportLanguage = 'en';
      const feature = task.industry ?? task.analysis ?? task.topic ?? task.briefing ?? task.internal;
      if (feature && !feature.prompt && !metadata.customPrompt) task.prompt = englishPrompt(task);
    }
    // Do not redirect an existing task to a WeChat account bound later.
    const wechatGeneration = this.wechatBinding?.generation;
    if (wechatGeneration) task.wechatGeneration = wechatGeneration;
    const noticeOwner = task.topicDigest ? metadata.digestOwner : metadata.reportNotificationOwner;
    if (noticeOwner) {
      const { openId, appId } = noticeOwner;
      task.notificationRecipient = openId;
      task.notificationApp = { ...application, ...(appId ? { appId } : {}) };
    }
    this.store.transaction(() => {
      // Pin the name with the first task, before the asynchronous Drive create.
      // Simply viewing the settings must never select a destination.
      if (this.cloudOnly && !root.folderToken && !this.store.setting('feishu') && !this.store.setting(defaultRootKey(application))) {
        this.store.saveSetting(defaultRootKey(application), root.rootName);
      }
      this.store.telemetry?.created?.(task,key);
      this.store.save(task);
      if (task.topicDigest) this.topicDigest.claim(task);
      this.store.event(id, 'user', task.prompt);
      if (key) this.store.saveRequest(key, serialized, id);
    });
    this.enqueue(id, 'research');
    metadata.onCreated?.(id);
    return this.require(id);
  }
  enqueue(id, stage, repair) { if (this.closed) return; if(this.active.has(id)||this.queue.some(j=>j.id===id))return; this.queue.push({ id, stage, ...(repair && {repair}) }); queueMicrotask(() => this.drain()); }
  researchWaiting(state = this.workbenchModels?.guard?.state()) {
    return !!state && (!!state.pause || state.single && [...this.active.values()].some(job => job.modelKey === state.key));
  }
  drain() {
    if(this.closed)return;
    clearTimeout(this.modelWake);
    this.modelWake=undefined;
    for (let i=0; i<this.queue.length;) {
      const {id,stage,repair}=this.queue[i];
      const model = stage==='research' && this.cloudOnly && this.workbenchModels?.guard?.state();
      if (model && this.researchWaiting(model)) {
        if (model.pause?.retryAt && !this.modelWake) {
          this.modelWake=setTimeout(() => this.drain(), Math.max(1,model.pause.retryAt-Date.now()));
          this.modelWake.unref();
        }
        i++;
        continue;
      }
      this.queue.splice(i,1);
      if(this.active.has(id))continue;
      const controller=new AbortController();this.active.set(id,{controller,promise:null,modelKey:model?.key});
      const promise=this.execute(id,stage,controller.signal,repair).finally(()=>{this.cloudWrites.release(id);this.active.delete(id);this.drain();});
      this.active.get(id).promise=promise;
    }
  }

  async execute(id, stage, signal, repair) {
    const t = this.require(id);
    const enter=reportAttempt(t);
    try {
      if (stage === 'research') {
        if (t.privateBriefingRetry) assertPrivateBriefingScope(this, t);
        upgradeFlatDaily(this.store, t);
        const dispatchingRetry = t.nativeSession && Boolean(t.runs.length || t.nativeSessionId) &&
          Boolean(t.topicDigest || t.topic?.window || t.briefing?.kind === 'daily');
        t.status = 'running'; t.stage = dispatchingRetry ? 'dispatch' : 'research'; t.error = null;
        t.mode = this.mode === 'native' && !t.nativeSession ? (t.mode ?? 'codex') : this.mode;
        const run = { id: newId(), ...(t.cloudOnly ? { feishuApp: t.feishuApp ?? { mode: 'default' } } : {}), startedAt: new Date().toISOString(), sessionId: null, status: 'running' };
        const route=this.active.get(id)?.modelKey;
        if (route && this.store.telemetry) run.modelActive=[...this.active.values()].filter(job=>job.modelKey===route).length;
        t.runs.push(run); this.save(t);
        if (t.nativeSession && (t.industry || t.briefing || t.internal || t.analysis)) {
          await ensureLibraryScope(this.store, t.feishuRoot, t.feishuApp);
          signal.throwIfAborted();
        }
        if (t.briefing) { t.briefingLibrary = this.reportFolderCache(t, briefingKey(t)); t.industryLibrary = library(this.store, t.feishuRoot, t.feishuApp); }
        if (t.internal) { t.internalFolders = this.reportFolderCache(t, internalFolderKey(t)); t.industryLibrary = library(this.store, t.feishuRoot, t.feishuApp); this.save(t); }
        if (t.industry) {
          t.industryLibrary = library(this.store, t.feishuRoot, t.feishuApp);
          // Refresh the agent's links on every attempt, but compare against the
          // original library when deciding whether this task created a document.
          t.initialCompanyUrls ??= t.industryLibrary.companies
            .filter(c => t.industry.companies.includes(c.name) && c.url).map(c => c.url);
          this.save(t);
        }
        if (t.analysis) {
          t.analysisSources = library(this.store, t.feishuRoot, t.feishuApp);
          const missing = missingAnalysisSources(t.analysisSources, t.analysis.companies);
          if (missing.length) throw new Error(`以下公司尚无公司档案报告：${missing.join('、')}`);
          t.analysisIndex = analysisLibrary(this.store, t.feishuRoot, t.feishuApp);
          this.save(t);
        }
        if (t.cloudOnly) {
          enter('authorization');
          const identity = await this.binding.requireBound(t.feishuApp ?? { mode: 'default' }, t.scheduled || t.reportRetry?.state === 'running' ? {allowDeferred:false,background:true} : undefined);
          if ((scheduledReport(t) || t.reportRetry?.state === 'running') && (identity.verifyDeferred || (t.notificationRecipient && identity.openId !== t.notificationRecipient)
              || (t.notificationApp?.appId && identity.appId !== t.notificationApp.appId))) {
            throw new ServiceError(428, '请恢复定时任务的原飞书账号后继续');
          }
          if (this.nativeSessions?.guardStorage) this.assertStorageLocation(t);
          enter('workspace');
          const pendingRoot=this.store.setting(folderCacheKey(t.feishuRoot));if(!this.directories&&(this.researcher.transport!=='dsh-native'||(pendingRoot?.owner&&!pendingRoot.folderToken&&pendingRoot.owner!==t.id&&!this.active.has(pendingRoot.owner))))this.prepareCloudRoot(t); this.save(t); }
        const priorTerminalId = t.terminalId;
        if (t.topicDigest) {
          this.topicDigest.assertTask(t);
          this.topicDigest.assertSources(t);
          this.topicDigest.assertNativeIdle(priorTerminalId);
        }
        enter('research');
        const report = await this.researcher.run(t, {
          signal, repair,
          beforeSupplement: t.topicDigest ? async () => {
            if (!await this.topicDigest.checkTaskOwner(t)) throw new ServiceError(428, '请恢复本次汇总绑定的飞书账号后重试');
            this.topicDigest.assertTask(t);
            this.topicDigest.assertSources(t);
            this.topicDigest.assertNativeIdle(t.terminalId);
          } : this.queuedSaves ? async () => {
            if (t.privateBriefingRetry) await verifyPrivateBriefingScope(this,t);
            const pending = this.queuedSaves.submissions?.get(id);
            if (pending) await pending.promise.catch(() => {});
            if (this.require(id).queuedSave) return;
            this.assertStorageLocation(t);
            this.queuedSaves.assertTask(t);
            const bound = await this.binding.requireBound(t.feishuApp, { allowDeferred:false });
            const app = this.binding.applicationSnapshot();
            const owner = t.notificationRecipient ?? t.feishuApp?.ownerOpenId;
            if (bound.verifyDeferred || (owner && bound.openId !== owner)
                || (t.feishuApp?.appId && bound.appId !== t.feishuApp.appId)
                || ['mode','appId','profile','ownerOpenId'].some(k => app?.[k] !== t.feishuApp?.[k])
                || (t.feishuRoot?.folderToken && this.feishuSettings(app).folderToken !== t.feishuRoot.folderToken))
              throw new ServiceError(428,'请恢复本次任务的飞书授权');
            this.assertStorageLocation(t);
            this.queuedSaves.assertTask(t);
          } : undefined,
          beforePrompt: t.topicDigest ? async () => {
            if (!await this.topicDigest.checkTaskOwner(t)) throw new ServiceError(428, '请恢复本次汇总绑定的飞书账号后重试');
            this.topicDigest.assertSources(t);
            this.topicDigest.assertNativeIdle(priorTerminalId);
            this.topicDigest.assertNativeIdle(t.terminalId);
          } : t.privateBriefingRetry ? () => verifyPrivateBriefingScope(this, t) : undefined,
          onPromptAccepted: dispatchingRetry ? () => {
            const latest = this.require(id);
            if (latest.stage !== 'dispatch' || latest.status !== 'running' || latest.runs.at(-1)?.id !== run.id) return;
            t.stage = latest.stage = 'research';
            this.save(latest);
          } : undefined,
          emit: (type, data) => this.event(id, type, type === 'cli' ? { ...data, runId: run.id } : data),
          session: sessionId => { run.sessionId = sessionId; if (t.nativeSession) t.nativeSessionId = sessionId; this.save(t); },
          terminal: terminalId => { run.terminalId = terminalId; t.terminalId = terminalId; t.terminalMode = !t.nativeSession; this.save(t); },
          checkpoint: text => { t.draft = text; this.save(t); },
        });
        if (report.queuedSave) return;
        enter('receipt');
        signal.throwIfAborted();
        if (t.cloudOnly) {
          const delivery = agentDeliverySchema.parse(report.cloudDelivery);
          if (delivery.status !== 'published') throw new Error('未收到有效飞书报告链接');
          const latest=this.require(id);t.feishuRoot=latest.feishuRoot;t.industryLibrary=latest.industryLibrary??t.industryLibrary;
          const meta = this.store.terminal(t.terminalId);
          if (meta?.agentHandoff) {
            enter('verification');
            try {
              if (report.requireReadback && !this.queuedSaves?.documents) throw new Error('无法核对飞书文档，请补交完整回执');
              await this.acceptHandoff(t,meta,delivery,signal);
            }
            catch (error) {
              if (!signal.aborted && delivery.url) {
                checkScope(this,t,meta,delivery);
                t.previousDelivery = { 待核对文档:delivery.url,
                  其他文档:delivery.companies?.map(({name,url})=>({name,url})), 纪要:delivery.minutesUrl };
              }
              throw error;
            }
            return;
          }
          enter('archive');
          this.cloudWrites.assertOwner(t);
          this.rememberCloudFolder(t, delivery);
          rememberTopic(this,t,delivery);
          this.rememberBriefing(t, delivery);
          this.rememberInternalMaterial(t, delivery);
          if (t.analysis) {
            if (!delivery.report) throw new Error('友商分析未交付报告元信息');
            if (delivery.url !== delivery.report.url) throw new Error('友商分析回执中的报告链接不一致');
            t.analysisReport = mergeAnalysisDelivery(this.store, t, delivery);
          } else {
            mergeCompanyDelivery(this.store, t, delivery);
            if (t.industry && t.industry.companies.some(name => !delivery.companies?.some(c => c.name === name))) throw new Error('部分公司未交付，已保存完成的公司，请重试补齐');
            if (t.internal && !delivery.reportFolderToken) throw new Error('内部资料交付缺少【内部解析资料】目录');
          }
          t.newReportUrls = newReceiptUrls(this.store, t, delivery);
          t.publication = agentPublication(delivery); t.status = 'ready'; t.stage = 'done';
          this.markReportNotificationPending(t);
          run.status = 'completed'; run.endedAt = new Date().toISOString(); this.save(t);
          this.cloudWrites.release(id);
          await this.notifyReportCompletion(t);
          this.event(id, 'system', t.internal ? '内部资料解析文档已保存到飞书；原始资料链接与解析结果可在历史记录或 AI 会话中查看。' : '报告已保存到飞书，可从首页报告卡片打开；原生会话可继续对话。'); return;
        }
        t.stage = 'report'; this.save(t);
        t.report = { ...reportSchema.parse(report), version: t.reports.length + 1, createdAt: new Date().toISOString() };
        t.reports.push(t.report); t.draft = t.report.markdown; t.status = 'ready'; run.status = 'completed'; run.endedAt = new Date().toISOString(); this.save(t);
      }
      signal.throwIfAborted();
      enter('publish');
      t.stage = 'publish'; t.publication.status = 'publishing'; t.publication.error = null; this.save(t);
      const publisher = this.publisher;
      t.publication = await publisher.publish(t, p => { t.publication = { ...p }; this.save(t); }, signal);
      signal.throwIfAborted(); t.stage = t.publication.owner === 'agent' && !['published', 'not_requested'].includes(t.publication.status) ? 'agent_delivery' : 'done'; this.save(t);
      if (t.autoUpload && t.publication.owner === 'agent' && t.publication.status === 'not_requested') {
        try { this.publishToFeishu(id, true); }
        catch (error) { const latest = this.require(id); latest.publication = { ...latest.publication, status: 'failed', error: error.message }; latest.stage = 'agent_delivery'; this.save(latest); }
        return;
      }
      this.event(id, 'system', t.publication.owner === 'agent' ? (t.publication.status === 'published' ? '终端 Agent 已回传飞书文档链接。' : '报告已生成并保留副本，可点击“上传飞书”交给终端 Agent 保存。') : t.publication.target === 'local' ? '报告已保存到本地文档。' : t.publication.target === 'feishu' ? '报告已成功保存到飞书。' : '报告已保存到本地演示文档。真实模式会返回飞书链接。');
    } catch (e) {
      repair?.reject();
      if (t.cloudOnly && this.require(id).queuedSave) return;
      const cancelled = e.code === 'USER_CANCELLED';
      const pauseReason = !signal.aborted && !cancelled && t.terminalId && modelPause(t,this.store.terminal(t.terminalId));
      const message = signal.aborted ? '执行已中断，已保留内容和记录' : pauseReason ? pauseMessage(pauseReason) : (e.message ?? '任务执行失败');
      if (t.stage === 'publish') { t.publication.status = signal.aborted ? 'interrupted' : 'failed'; t.publication.error = message; }
      else { t.status = (cancelled || signal.aborted && !(this.closed && t.topicDigest)) ? 'interrupted' : 'failed'; t.error = message; const run = t.runs.at(-1); if (run) { run.status = t.status; run.endedAt = new Date().toISOString(); if(t.nativeSession&&t.terminalId)run.failedTurnSequence=this.store.terminal(t.terminalId)?.turnSequence??0; } }
      if (t.cloudOnly) { const saved = this.require(id); if (saved.feishuRoot?.folderToken) t.feishuRoot = saved.feishuRoot; }
      if (scheduledReport(t) && !t.queuedSave) {
        if (signal.aborted && signal.reason?.code === 'RUNTIME_STOP') {
          t.resumeReason = 'restart';
          t.error = '工作台重启后将核对原计划和账号，继续本期任务。';
        }
        else if (!signal.aborted && !pauseReason && e.status === 428) t.resumeReason = 'authorization';
      }
      const interruption = signal.aborted ? (signal.reason?.code === 'RUNTIME_STOP' ? 'plugin_shutdown' : 'user_cancel')
        : cancelled ? 'session_cancel' : undefined;
      this.save(t,e,interruption); this.event(id, 'error', message);
    }
  }
  assertStorageLocation(t) {
    const keys = t.topic ? ['topics', t.topic.topicId] : t.topicDigest ? ['topics'] : t.analysis ? ['analysis','library']
      : t.internal ? ['internal','library'] : t.briefing ? [t.briefing.kind,'library'] : t.industry ? ['library'] : [];
    const settings = this.feishuSettings();
    const current = settings.locations;
    if ((t.feishuRoot && (settings.rootName !== t.feishuRoot.rootName ||
        (t.feishuRoot.folderToken && t.feishuRoot.folderToken !== settings.folderToken))) ||
      keys.some(key => t.feishuRoot?.locations?.[key]?.token !== current?.[key]?.token))
      throw new ServiceError(409, '该任务属于其他存储位置，请切回原目录后重试');
  }
  retry(id, stage, { privateBriefing = false, dailyRecovery, resume = false, repair, verifyModel=false, retrySource } = {}) {
    const t = this.require(id);
    if (t.nativeSession && !t.queuedSave && stage !== 'publish') this.workbenchModels?.guard?.assertReady();
    const retryResearch=t.nativeSession && !t.queuedSave && stage==='research';
    const previousTurn=retryResearch && t.terminalId && this.store.terminal(t.terminalId);
    const selected=retryResearch && this.store.setting('workbench-model');
    const switched=previousTurn?.routeRevision!==undefined ?
      previousTurn.routeRevision!==(selected?.routeRevision ?? selected?.revision ?? null) : undefined;
    const quotaHold=retryResearch && (t.reportRetry?.state==='quota' || modelPause(t,previousTurn)==='quota');
    if (quotaHold && (resume || dailyRecovery) && !dailyRecovery?.modelChanged)
      throw new ServiceError(409,pauseMessage('quota'));
    const missing=retryResearch && t.reportRetry?.state==='model_missing' && modelPause(t,previousTurn)==='model_missing';
    if (missing && !switched && !dailyRecovery && !verifyModel && !privateBriefing && retrySource!=='digest') {
      throw Object.assign(new ServiceError(409,'上次调用未找到模型。请切换模型，或检查配置后再用原任务验证。'),{code:'MODEL_CHECK_REQUIRED'});
    }
    if (privateBriefing) assertPrivateBriefingScope(this, t);
    if (t.nativeSession && t.terminalId && isNativeRetry(t, this.store.terminal(t.terminalId)))
      throw new ServiceError(409, '原 AI 会话正在执行，请勿重复重试');
    if (t.topicDigest) {
      if (stage !== 'publish' && !t.queuedSave) this.topicDigest.prepareResearchRetry(t);
      else this.topicDigest.assertTask(t);
    }
    this.assertStorageLocation(t);
    // Save the inspection count in the same write that activates the retry.
    if (dailyRecovery) {
      t.dailyRecovery = dailyRecovery;
      t.reportRetry = {state:'running', attempts:dailyRecovery.attempts};
    } else if (resume) t.reportRetry = {state:'resuming',attempts:t.dailyRecovery?.attempts ?? 0};
    else delete t.reportRetry;
    if (t.queuedSave && this.queuedSaves) return this.queuedSaves.retry(t);
    if (this.queuedSaves?.submissions?.has(id)) throw new ServiceError(409, '正在确认保存结果，请稍后再试');
    assertTopicAvailable(this,t.topic,t.feishuRoot,t.feishuApp);
    assertDocumentAvailable(this,t);
    if (t.nativeSession && !this.nativeSessions) throw new ServiceError(503, '请在宿主 DSH 插件中重试此原生会话');
    if (this.active.has(id) || this.queue.some(x => x.id === id)) throw new ServiceError(409, '任务正在执行，请勿重复重试');
    if (stage === 'publish') {
      if (this.publisher.kind === 'agent') throw new ServiceError(410, '飞书保存由终端 Agent 负责，请在原会话中继续保存或授权，不需要重新调研');
      if (!t.report || !['failed', 'interrupted'].includes(t.publication.status)) throw new ServiceError(409, '当前任务不需要重试保存');
      t.publication.status = 'pending';
    } else {
      if (!['failed', 'interrupted'].includes(t.status)) throw new ServiceError(409, '当前任务不需要重试调研');
      if (t.cloudOnly && !t.topicDigest && !t.topic) {
        const chosen = this.binding?.applicationSnapshot?.() ?? { mode: 'default' }, previous = t.feishuApp ?? { mode: 'default' };
        if (chosen.profile !== previous.profile || chosen.mode !== previous.mode || chosen.appId !== previous.appId) {
          if (t.runs.at(-1) && !t.runs.at(-1).feishuApp) t.runs.at(-1).feishuApp = previous;
          delete t.previousDelivery;
          delete t.initialCompanyUrls;
          t.feishuApp = chosen; t.feishuRoot = this.feishuSettings(chosen);
          this.event(id, 'system', '本次重试使用当前已选的飞书应用，历史执行配置保留。');
        }
      }
      const latest = this.aiSettings?.snapshot();
      if (latest && latest.agent === (t.ai?.agent ?? 'codex')) t.ai = latest;
      if (privateBriefing) t.privateBriefingRetry = true;
      else delete t.privateBriefingRetry;
      delete t.resumeReason;
      t.retrySource=repair?'assistant':privateBriefing?'feishu':resume?'restart':
        dailyRecovery?.modelChanged?(retrySource ?? 'model_switch'):dailyRecovery?'scheduled':
        missing && verifyModel?'model_check':retrySource ?? 'manual';
      t.retryModelSwitched=switched;
      t.retryAfterQuota=Boolean(quotaHold);
      t.status = 'queued'; t.stage = 'queued'; t.error = null;
    }
    this.save(t); this.event(id, 'system', stage === 'publish' ? '仅重试保存报告，复用已生成内容。' : t.cloudOnly ? '重试当前任务，保留历史会话和执行记录。' : '重新执行调研，保留上次会话与草稿。'); this.enqueue(id, stage, repair); return this.require(id);
  }
  publishToFeishu(id, automatic = false) {
    const t = this.require(id);
    if (t.cloudOnly) throw new ServiceError(409, '报告只存储在飞书，请在原生会话继续处理保存要求');
    if (!t.report) throw new ServiceError(409, '报告尚未生成，请等待调研完成');
    if (!this.terminals) throw new ServiceError(503, '当前服务未启用终端 Agent');
    if (!automatic && (this.active.has(id) || this.queue.some(x => x.id === id))) throw new ServiceError(409, '调研正在收尾，请稍后上传');
    if (t.publication.target === 'feishu' && t.publication.status === 'published') return t;
    const existing = t.terminalId ? this.store.terminal(t.terminalId) : null;
    const authorizationExpired = t.publication.status === 'awaiting_authorization' && t.publication.expiresAt && Date.parse(t.publication.expiresAt) <= Date.now();
    if (!authorizationExpired && t.publication.requestId && ['publishing', 'awaiting_authorization'].includes(t.publication.status) && existing && ['created', 'running'].includes(existing.status)) return t;
    const requestId = newId();
    const manager = t.nativeSession ? this.nativeSessions : this.terminals;
    if (!manager) throw new ServiceError(503, '此宿主原生会话需要在 DSH 插件中继续');
    const meta = manager.queueUpload(t, requestId);
    if (t.publication.target === 'local') t.localPublication = { ...t.publication };
    t.terminalId = meta.id; t.terminalMode = !t.nativeSession;
    t.publication = agentPublication({ status: 'publishing', requestId }); t.stage = 'agent_delivery';
    this.save(t); this.event(id, automatic ? 'system' : 'user', automatic ? '调研已完成，自动交给原会话 Agent 保存到飞书根目录，不重新调研。' : '上传飞书：仅保存当前报告，由终端 Agent 执行，不重新调研。');
    try { manager.dispatchPending(meta.id); } catch {
      this.recordAgentDelivery(id, meta.id, { status: 'failed', requestId, error: '无法发送上传指令，报告已保留，请恢复终端后重试上传。' });
      throw new ServiceError(503, '无法发送上传指令，请恢复终端后重试上传');
    }
    return this.require(id);
  }
  markReportNotificationPending(t, documents) {
    this.documentNotifications?.register(t, documents);
    if (documents && !documents.some(doc => !doc.separate)) return;
    const newNotice = t.internal ? [t.publication.url,t.publication.minutesUrl].some(url=>url && isNewReport(t,url))
      : hasReportNotification(t) && isNewReport(t,t.publication.url) && (t.publication.url || t.publication.noUpdates);
    if (newNotice && t.publication.status === 'published' && !t.notification) {
      t.notification = { status: 'pending' };
      this.feishuRecovery?.track(t.id,undefined,t.notification);
    }
  }
  async notifyReportCompletion(t, reportDocuments) {
    // Delivery is already committed. A failure to notify must not change report status.
    if (t.newReportUrls?.length === 0) return;
    void this.wechatNotifications?.report(t, reportDocuments).catch(() => {});
    if (hasReportNotification(t) && isNewReport(t, t.publication.url)) await this.notifications?.send(t.id).catch(() => {});
    if (t.internal) await this.internalNotifications?.send(t.id).catch(() => {});
    await this.documentNotifications?.resume(t).catch(() => {});
  }
  completeQueuedSave(t, delivery) {
    this.rememberCloudFolder(t, delivery);
    rememberTopic(this, t, delivery);
    this.rememberBriefing(t, delivery);
    this.rememberInternalMaterial(t, delivery);
    if (t.analysis) t.analysisReport = mergeAnalysisDelivery(this.store, t, delivery);
    t.publication = { ...agentPublication(delivery), owner: 'platform' };
    t.status = 'ready';
    t.stage = 'done';
    this.markReportNotificationPending(t);
    const run = t.runs.at(-1);
    if (run) { run.status = 'completed'; run.endedAt = new Date().toISOString(); }
    this.save(t);
    this.event(t.id, 'system', delivery.url ? '飞书保存和核对已完成。' : '本轮没有待写入的公司事实。');
  }
  reportFolderCache(task, key) {
    const record = this.store.setting(key);
    // Legacy schedule keys can be shared by different URLs with the same
    // display name. Only carry a known child into its original root.
    if (!record || (record.rootFolderToken && record.rootFolderToken !== task.feishuRoot.folderToken) ||
        (this.nativeSessions?.guardStorage && !record.rootFolderToken)) return {};
    return record;
  }
  rememberBriefing(t, delivery, direct = false) {
    if (!t.briefing) return;
    assertDocumentAvailable(this,t);
    if (delivery.noUpdates && delivery.partial) throw new Error('资料缺口不能标记为全部无更新');
    if (delivery.status === 'published' && !delivery.noUpdates && !delivery.partial && !direct && (!delivery.libraryFolderToken || !delivery.manifestUrl || !delivery.companies?.length)) throw new Error('日报/周报尚未完成公司档案增量同步');
    const key=briefingKey(t), prior=this.reportFolderCache(t, key);
    if (prior.folderToken && delivery.reportFolderToken && prior.folderToken !== delivery.reportFolderToken) throw new Error('日报/周报子目录不一致');
    if (delivery.status === 'published' && !delivery.reportFolderToken) throw new Error('日报/周报交付缺少子目录');
    if (delivery.reportFolderToken) this.store.saveSetting(key,{...prior,rootFolderToken:t.feishuRoot.folderToken,folderToken:delivery.reportFolderToken});
  }
  rememberInternalMaterial(t, delivery) {
    if (!t.internal) return;
    assertDocumentAvailable(this,t);
    normalizeInternalDelivery(t,delivery);
    const key = internalFolderKey(t), prior = this.reportFolderCache(t, key);
    if (prior.transcriptFolderToken && delivery.reportFolderToken && prior.transcriptFolderToken !== delivery.reportFolderToken) throw new Error('内部解析资料子目录不一致');
    if (prior.sourceFolderToken && delivery.sourceFolderToken && prior.sourceFolderToken !== delivery.sourceFolderToken) throw new Error('原始内部资料子目录不一致');
    for (const field of ['materialFolderToken', 'minutesFolderToken']) if (prior[field] && delivery[field] && prior[field] !== delivery[field]) throw new Error('内部资料子目录不一致');
    const next = {
      ...prior,
      ...(delivery.materialFolderToken ? { materialFolderToken: delivery.materialFolderToken } : {}),
      ...(delivery.minutesFolderToken ? { minutesFolderToken: delivery.minutesFolderToken } : {}),
      ...(delivery.reportFolderToken ? { transcriptFolderToken: delivery.reportFolderToken } : {}),
      ...(delivery.sourceFolderToken ? { sourceFolderToken: delivery.sourceFolderToken } : {}),
    };
    if (Object.keys(next).length) {
      if (t.feishuRoot.folderToken) next.rootFolderToken = t.feishuRoot.folderToken;
      t.internalFolders = next;
      this.store.saveSetting(key, next);
    }
    const sourceTitle = typeof delivery.sourceTitle === 'string' ? delivery.sourceTitle.trim() : '';
    if (sourceTitle) t.internal.sourceLabel = sourceTitle;
    // Keep partial documents available for retries even when final validation fails.
    t.publication = agentPublication({ ...delivery, status: delivery.status === 'published' ? 'publishing' : delivery.status });
    if (delivery.status === 'published' && t.internal.workflowVersion === 1534) {
      if (!delivery.materialFolderToken || !delivery.reportFolderToken || !delivery.minutesFolderToken || !delivery.sourceFolderToken || !delivery.minutesUrl || delivery.minutesUrl === delivery.url) throw new Error('内部资料尚未完成逐字稿、会议纪要及目录交付');
      if (t.internal.uploadEligible && !delivery.sourceMaterialUrl) throw new Error('原始资料尚未上传');
      if (!Array.isArray(delivery.companies)) throw new Error('缺少内部资料公司同步结果');
      if (delivery.companies.length && (!delivery.libraryFolderToken || !delivery.manifestUrl)) throw new Error('内部资料尚未完成信息库增量同步');
    }

  }
  gapChecks = new Map();
  recheckGap(task) {
    if (!this.queuedSaves?.documents || task.status !== 'failed' || !(task.analysis || task.industry) ||
        !task.terminalId || this.gapChecks.has(task.id) || this.active.has(task.id)) return;
    const meta = this.store.terminal(task.terminalId);
    const receipt = legacyGapReceipt(task, meta);
    if (!receipt) return;
    const check = this.acceptHandoff(task, meta, receipt, undefined, 'recheck').catch(() => {
      if (!this.closed) this.store.runtimeLog('handoff.recheck.unverified', {}, 'warn');
    }).finally(() => this.gapChecks.delete(task.id));
    this.gapChecks.set(task.id, check);
    return check;
  }
  async acceptHandoff(task, meta, receipt, signal, mode = 'initial') {
    const retry = mode === 'continuation', recheck = mode === 'recheck';
    const original = recheck && JSON.stringify(receipt);
    const check={};
    try {
      await verifyHandoff(this,task,meta,receipt,signal,recheck,check);
    } catch (error) {
      const current = this.store.terminal(meta.id);
      if (mode === 'initial' && current?.receiptTrace && current.turnSequence === meta.turnSequence) {
        current.receiptTrace.last = 'verification_failed';
        current.receiptTrace.check = check;
        this.store.saveTerminal(current);
      }
      throw error;
    }
    const latest = this.require(task.id), state = this.store.terminal(meta.id);
    if (this.closed || state?.turnSequence !== meta.turnSequence || state.lastTurnReason !== 'completed' ||
        latest.status !== (retry || recheck ? task.status : 'running') ||
        (retry || recheck) && this.active.has(task.id) ||
        retry && !freshContinuation(latest,state,Date.parse(state.lastTurnCompletedAt)) ||
        recheck && (latest.updatedAt !== task.updatedAt || latest.runs.at(-1)?.id !== task.runs.at(-1)?.id ||
          JSON.stringify(legacyGapReceipt(latest,state)) !== original))
      throw new Error('原会话状态已变化，未接收旧结果');
    checkScope(this,latest,state,receipt);
    this.store.transaction(() => {
      this.rememberCloudFolder(latest,receipt);
      rememberTopic(this,latest,receipt);
      this.rememberBriefing(latest,receipt,true);
      this.rememberInternalMaterial(latest,receipt);
      if (latest.analysis) {
        if (!receipt.report) throw new Error('友商分析未交付报告元信息');
        if (receipt.report.url !== receipt.url) throw new Error('友商分析报告链接不一致');
        latest.analysisReport = mergeAnalysisDelivery(this.store,latest,receipt,{delivered:!recheck});
      } else {
        if (recheck && latest.industry?.companies.some(name=>!receipt.companies?.some(c=>c.name===name)))
          throw new Error('公司档案交付不完整');
        mergeCompanyDelivery(this.store,latest,receipt,{preserveExisting:recheck});
      }
      const unchanged = latest.analysis && receipt.noUpdates && latest.previousDelivery?.待核对文档 === receipt.url;
      latest.newReportUrls = recheck || unchanged ? [] : newReceiptUrls(this.store,latest,receipt);
      latest.publication = agentPublication(receipt);
      delete latest.previousDelivery;
      latest.status = 'ready'; latest.stage = 'done'; latest.error = null;
      if (latest.topicDigest) this.topicDigest.acceptAgentResult(latest);
      else if (!recheck) this.markReportNotificationPending(latest);
      if (retry) latest.runs.push({id:newId(), startedAt:state.lastTurnStartedAt,
        sessionId:meta.sessionId,terminalId:meta.id,feishuApp:latest.feishuApp});
      const run = latest.runs.at(-1);
      run.status = 'completed';
      if (mode === 'initial' && state.receiptTrace && this.queuedSaves?.documents) {
        state.receiptTrace.verified = true;
        state.receiptTrace.check = check;
        this.store.saveTerminal(state);
      }
      if (recheck) delete run.failedTurnSequence;
      else run.endedAt = new Date().toISOString();
      this.save(latest);
    });
    if (recheck) {
      this.event(task.id,'system','已核对原飞书文档和索引，资料不足提示已保留。');
      return;
    }
    this.event(task.id,'system','Agent 已完成交付，工作台验收通过。');
    if (latest.topicDigest) this.topicDigest.notifyAgentResult(latest);
    else await this.notifyReportCompletion(latest);
  }
  recordAgentDelivery(id, terminalId, input) {
    const t = this.require(id); if (t.terminalId !== terminalId || !t.report && !t.cloudOnly) return;
    const delivery = agentDeliverySchema.parse(input);
    const alreadyReady = t.status === 'ready' && t.publication.status === 'published';
    if (t.cloudOnly) {
      const meta = this.store.terminal(terminalId); if (!meta || delivery.requestId !== meta.deliveryRequestId) return;
      const run = t.runs.at(-1);
      const turnEnd = Date.parse(meta.lastTurnCompletedAt);
      // Native DSH Retry continues the existing session without executing retry()
      // here. Only reconcile a fresh successful turn after the previous run ended;
      // old receipts, cancellations and incomplete turns must remain failures.
      const nativeRetryCompleted = !this.active.has(id) && freshContinuation(t, meta, turnEnd)
        && delivery.status === 'published' && meta.activity === 'waiting_input' && meta.lastTurnReason === 'completed'
        && JSON.stringify(delivery) !== meta.turnInitialDeliveryKey;
      if (meta.agentHandoff) {
        if (!nativeRetryCompleted || meta.reviewedTurn === meta.turnSequence) return;
        meta.reviewedTurn = meta.turnSequence;
        this.store.saveTerminal(meta);
        void this.acceptHandoff(t,meta,delivery,undefined,'continuation').catch(error=>{
          if (!this.closed) this.event(id,'error',error.message);
        });
        return;
      }
      try {
        // This is read-only reconciliation of a finished host turn, not a new
        // remote write. Its original run has already released the saving lock.
        if (!nativeRetryCompleted) this.cloudWrites.assertOwner(t);
        if (nativeRetryCompleted && (!delivery.folderToken || delivery.report && !delivery.analysisFolderToken || t.industry && !t.industry.companies.every(name => delivery.companies?.some(c => c.name === name)))) return;
        this.rememberCloudFolder(t, delivery);
        rememberTopic(this,t,delivery);
          this.rememberBriefing(t, delivery);
        this.rememberInternalMaterial(t, delivery);
        if (t.analysis) {
          if (delivery.report) {
            if (delivery.url !== delivery.report.url) return;
            t.analysisReport = mergeAnalysisDelivery(this.store, t, delivery);
          } else if (delivery.status === 'published') return;
        } else {
          mergeCompanyDelivery(this.store, t, delivery);
        }
      } catch { return; }
      // An older deadline may have rejected a valid receipt. Recover only a
      // completed, matching delivery within the current limit, never a cancelled
      // or genuinely overdue run. Keep recognizing previously persisted errors.
      const elapsed = Date.parse(meta.lastTurnCompletedAt) - Date.parse(run?.startedAt);
      if (!nativeRetryCompleted && !t.analysis && t.status === 'failed' && /超时|^调研超过 \d+(?:\.\d+)? 分钟/.test(t.error ?? '') && meta.activity === 'waiting_input' && meta.lastTurnReason === 'completed' && elapsed >= 0 && elapsed <= RESEARCH_TIMEOUT_MS && delivery.status === 'published' && delivery.folderToken && (!t.industry || t.industry.companies.every(name => delivery.companies?.some(c => c.name === name)))) {
        t.status = 'ready'; t.error = null; run.status = 'completed'; run.endedAt = meta.lastTurnCompletedAt;
        this.event(id, 'system', `已核对原会话有效交付，完成时间未超过 ${RESEARCH_TIMEOUT_MINUTES} 分钟，恢复完成状态；未重新调研。`);
      }
      if (nativeRetryCompleted) {
        t.newReportUrls = newReceiptUrls(this.store, t, delivery);
        t.status = 'ready'; t.stage = 'done'; t.error = null; t.publication = agentPublication(delivery);
        this.markReportNotificationPending(t);
        t.runs.push({ id: newId(), startedAt: meta.lastTurnStartedAt, endedAt: meta.lastTurnCompletedAt, sessionId: meta.sessionId, terminalId,
          ...(t.feishuApp ? { feishuApp: t.feishuApp } : {}), status: 'completed' });
        this.save(t); this.event(id, 'agent-delivery', t.publication);
        this.event(id, 'system', '已核对原生会话重试后的有效交付，任务状态已同步完成；未重新调研。');
        this.cloudWrites.release(id);
        void this.notifyReportCompletion(t);
        return;
      }
      if ((t.briefing || t.internal || t.topic?.window) && delivery.status === 'published') t.publication = agentPublication(delivery);
      this.store.save(t); if (t.status !== 'ready') return;
    }
    if (t.publication.status === 'not_requested' || t.publication.requestId && delivery.requestId !== t.publication.requestId) return;
    const publication = agentPublication(delivery);
    if (JSON.stringify(t.publication) === JSON.stringify(publication)) {
      if (!alreadyReady) void this.wechatNotifications?.report(t).catch(() => {});
      return;
    }
    t.publication = publication; t.stage = delivery.status === 'published' ? 'done' : 'agent_delivery';
    this.save(t);
    this.event(id, 'agent-delivery', publication);
    if (t.newReportUrls?.length === 0) return;
    void this.wechatNotifications?.report(t).catch(() => {});
  }
  agentTerminalExited(id, terminalId) {
    if (this.closed) return;
    const t = this.require(id);
    if (t.terminalId === terminalId && t.report && t.publication.owner === 'agent' && ['waiting_agent', 'publishing'].includes(t.publication.status)) {
      this.recordAgentDelivery(id, terminalId, { ...(t.publication.requestId ? { requestId: t.publication.requestId } : {}), status: 'failed', error: '终端已退出，飞书保存尚未完成；报告已保留，请恢复原会话后继续保存。' });
    }
  }
  cancel(id) {
    const t = this.require(id); const active = this.active.get(id);
    if (t.queuedSave && this.queuedSaves) return this.queuedSaves.cancel(t);
    if (active) active.controller.abort();
    else { const index = this.queue.findIndex(x => x.id === id); if (index < 0) throw new ServiceError(409, '任务当前未在执行'); this.queue.splice(index, 1); t.status = 'interrupted'; t.stage = 'queued'; this.save(t,undefined,'user_cancel'); }
    return this.require(id);
  }
  recover() {
    const notificationsToRetry = [];
    const tasks = this.store.list();
    this.missedCompanyLinks = missedCompanyLinks(this.store, tasks);
    for (const t of tasks) {
      try{assertDocumentAvailable(this,t);}catch{continue;}
      if(t.topic){try{assertTopicAvailable(this,t.topic,t.feishuRoot,t.feishuApp);}catch{continue;}}
      void this.recheckGap(t);
      this.feishuRecovery?.restore(t);
      this.scheduledRecovery?.track(t);
      if (t.status === 'failed' && t.terminalId && t.error === '本轮会话已结束，但平台未收到可保存的增量，请在工作台重试') {
        const issue = modelIssue(this.store, t, this.store.terminal(t.terminalId));
        if (issue) { t.error = issue.message; this.store.save(t); }
      }
      if (!this.feishuRecovery && t.status === 'ready' && t.publication?.status === 'published')
        void this.documentNotifications?.resume(t).catch(() => {});
      const recoverStandaloneNotice = isStandaloneReport(t) && ['pending', 'sending'].includes(t.notification?.status);
      if (!recoverStandaloneNotice && (hasReportNotification(t) || t.internal) && t.notification?.status === 'sending') {
        t.notification = { ...t.notification, status: 'failed', error: '服务重启，通知结果待核对；报告已保留，可重试通知。' };
        this.store.save(t);
      }
      if (t.status === 'running' && this.queuedSaves?.recover(t)) continue;
      if (t.status === 'queued' && scheduledReport(t) && this.scheduledRecovery) {
        t.status = 'interrupted'; t.resumeReason = 'restart'; this.save(t,undefined,'restart_recovery');
      }
      else if (t.status === 'queued') this.enqueue(t.id, 'research');
      else if (t.status === 'running' && t.topicDigest) {
        t.status = 'failed'; t.error = '工作台重启导致汇总会话中断，将复用原会话重试';
        const run = t.runs.at(-1);
        if (run) { run.status = 'interrupted'; run.endedAt = new Date().toISOString(); }
        this.save(t,undefined,'restart_recovery');
      }
      else if (t.status === 'running') {
        if (scheduledReport(t)) t.resumeReason = 'restart';
        t.status = 'interrupted';
        t.error = t.cloudOnly ? '服务重启导致调研中断，任务与会话已保留，请先核对飞书文档后重试' : '服务重启导致调研中断，已保留草稿与会话，请重试';
        const run = t.runs.at(-1);
        if (run) {
          run.status = 'interrupted';
          run.endedAt = new Date().toISOString();
          if (t.nativeSession && t.terminalId) run.failedTurnSequence = this.store.terminal(t.terminalId)?.turnSequence ?? 0;
        }
        this.save(t,undefined,'restart_recovery');
        this.event(t.id, 'system', t.error);
      }
      else if (t.report && t.publication.owner === 'agent' && t.publication.requestId && t.publication.status === 'publishing') { t.publication.status = 'failed'; t.publication.error = '服务重启导致上传中断，报告已保留，请点击重试上传，由 Agent 先核对已有文档。'; this.save(t); }
      else if (t.report && t.autoUpload && t.publication.status === 'not_requested') this.enqueue(t.id, 'publish');
      else if (t.report && ['publishing', 'pending'].includes(t.publication.status)) this.enqueue(t.id, 'publish');
      this.nativeSessions?.restoreDelivery?.(t);
      if (t.status === 'ready' && t.publication?.status === 'published' && t.notification?.status !== 'sent'
        && (!this.feishuRecovery || !t.notification) && (recoverStandaloneNotice || t.scheduled && (t.briefing || t.topic?.window))) notificationsToRetry.push(t.id);
    }
    void this.feishuRecovery?.tick();
    for (const id of notificationsToRetry) void this.notifications?.send(id).catch(() => {});
  }
  async close() { this.closed = true; clearTimeout(this.modelWake); this.cloudWrites.close(); const jobs = [...this.active.values()]; for (const j of jobs) j.controller.abort(Object.assign(new Error('工作台正在关闭'), { code:'RUNTIME_STOP' })); await Promise.allSettled([...this.gapChecks.values(), this.feishuRecovery?.close(), this.scheduledRecovery?.close(), ...jobs.map(j => j.promise), this.queuedSaves?.close(), this.topicDigest?.close(), this.topicSchedules?.close?.()]); await this.wechatBinding?.close(); await this.wechatNotifications?.close?.(); await this.documentNotifications?.close(); await this.notifications?.close(); await this.internalNotifications?.close(); await this.topicDeletions?.close(); await this.internalReconciliation?.close(); await this.documentDeletions?.close(); this.bus.removeAllListeners(); }
}
