import { assertDocumentAvailable } from './document-deletion-state.mjs';
import { topicMetadata, rememberTopic, assertTopicAvailable } from './topics.mjs';
import {CloudWrites} from './cloud-writes.mjs';
import { briefingInput, briefingKey } from './briefings.mjs';
import { RESEARCH_TIMEOUT_MS } from './cloud-research.mjs';
import { industryInputSchema, preferences, DEFAULT_COMPANIES, library, mergeCompanyDelivery } from './industry.mjs';
import { analysisInputSchema, analysisLibrary, mergeAnalysisDelivery, missingAnalysisSources } from './analysis.mjs';
import { EventEmitter } from 'node:events';
import { z } from 'zod';
import { folderSettings, folderCacheKey } from './feishu-folder.mjs';
import { DEFAULT_FEISHU_ROOT_NAME, LEGACY_FEISHU_ROOT_NAME } from './product.mjs';
import { internalFolderKey, internalMaterialMetadataSchema, normalizeInternalDelivery } from './internal-materials.mjs';
import { newId } from './store.mjs';
import { promptFor, reportSchema } from './report.mjs';
import { agentDeliverySchema, agentPublication } from './agent-delivery.mjs';
import { ServiceError } from './service-error.mjs';

export const createSchema = z.object({ direction: z.string().trim().min(2, '调研方向至少填写两个字').max(200), sources: z.string().trim().min(1).max(2000).default('web'), prompt: z.string().trim().min(10).max(14000).optional(), topic: topicMetadata.optional(), industry: industryInputSchema.optional(), analysis: analysisInputSchema.optional(), briefing: briefingInput.extend({ window: z.object({start:z.string(),end:z.string(),display:z.string()}) }).optional(), internal: internalMaterialMetadataSchema.optional() }).refine(value => [value.topic,value.industry,value.analysis,value.briefing,value.internal].filter(Boolean).length <= 1, '任务不能同时包含公司调研和友商分析配置');
const creationPermit = Symbol('feishu-bound');
const scheduledAuthorizationError = '定时任务因飞书授权不可用未执行。恢复原应用和账号的授权后可重试。';
const sameScheduledAccount = (saved, current) => Boolean(saved?.appId && saved?.ownerOpenId) &&
  ['mode', 'profile', 'appId', 'ownerOpenId'].every(field => saved[field] === current?.[field]);
const knownOpenApiActor = application => [application?.appId, application?.ownerOpenId]
  .every(value => typeof value === 'string' && Boolean(value.trim()));
const sameOpenApiActor = (original, current) => knownOpenApiActor(original) && sameScheduledAccount(original, current);
const openApiActorChanged = () => new ServiceError(409, '飞书应用或账号与原任务不一致，请恢复原绑定后重试。');
const openApiActorUnknown = () => new ServiceError(409, '无法确认原飞书应用和账号，不能使用当前绑定代替。');
export { ServiceError } from './service-error.mjs';
export class ResearchService {
  constructor(store, researcher, publisher, { mode = 'demo' } = {}) {
    this.store = store; this.researcher = researcher; this.publisher = publisher; this.mode = mode; this.bus = new EventEmitter(); this.active = new Map(); this.queue = []; this.closed = false; this.cloudWrites=new CloudWrites(this);
  }
  require(id) { const t = this.store.get(id); if (!t) throw new ServiceError(404, '调研任务不存在'); return t; }
  event(id, type, data) { const e = this.store.event(id, type, data); this.bus.emit(id, e); return e; }
  save(task) { this.store.save(task); this.event(task.id, 'state', { status: task.status, stage: task.stage, publication: task.publication.status }); }
  feishuSettings(application = this.binding?.applicationSnapshot?.()) {
    const scope = {
      ...(application?.profile ? { applicationProfile: application.profile } : {}),
      ...(application?.ownerOpenId ? { applicationOwnerOpenId: application.ownerOpenId } : {}),
    };
    const configured = this.store.setting('feishu');
    let settings = { ...(configured ?? { rootName: DEFAULT_FEISHU_ROOT_NAME }), ...scope };
    let cached = !settings.folderToken && this.store.setting(folderCacheKey(settings));
    if (!configured && !cached?.folderToken && !cached?.owner) {
      const legacy = { rootName: LEGACY_FEISHU_ROOT_NAME, ...scope };
      const previous = this.store.setting(folderCacheKey(legacy));
      if (previous?.folderToken || previous?.owner) { settings = legacy; cached = previous; }
    }
    return cached?.folderToken ? { ...settings, folderToken: cached.folderToken } : settings;
  }
  setFeishuSettings(input) { this.store.saveSetting('feishu', folderSettings(input)); return this.feishuSettings(); }
  assertOpenApiActor(original) {
    if (!knownOpenApiActor(original)) throw openApiActorUnknown();
    if (!sameOpenApiActor(original, this.binding.applicationSnapshot())) throw openApiActorChanged();
  }
  async requireOpenApiActor(original) {
    this.assertOpenApiActor(original);
    const bound = await this.binding.requireBound(original);
    this.assertOpenApiActor(original);
    if (bound?.appId !== original.appId || bound?.openId !== original.ownerOpenId) throw openApiActorChanged();
    return bound;
  }
  assertOpenApiTaskActor(task) {
    const application = task.feishuApp;
    this.assertOpenApiActor(application);
    // Legacy CLI retries could switch apps after a run. A newer task snapshot
    // must not override evidence of a different original actor in its history.
    if (task.runs?.some(({ feishuApp }) =>
      (feishuApp?.appId && feishuApp.appId !== application.appId) ||
      (feishuApp?.ownerOpenId && feishuApp.ownerOpenId !== application.ownerOpenId)) ||
      (task.queuedSave?.ownerOpenId && task.queuedSave.ownerOpenId !== application.ownerOpenId)) throw openApiActorChanged();
  }
  async requireOpenApiTaskActor(task) {
    this.assertOpenApiTaskActor(task);
    return this.requireOpenApiActor(task.feishuApp);
  }
  assertOpenApiWorkflow(task, stage) {
    if (this.openApiStorage && (stage === 'publish' || !task.cloudOnly || !task.nativeSession)) {
      throw new ServiceError(409, '已保留旧报告和会话；旧会话上传流程不能使用新飞书授权');
    }
  }
  assertOpenApiOccurrence(task, { application, root }) {
    this.assertOpenApiTaskActor(task);
    if (!task.briefing || task.scheduled?.kind !== task.briefing.kind || !sameOpenApiActor(application, task.feishuApp) ||
        task.feishuRoot?.rootName !== root.rootName || task.feishuRoot?.folderUrl !== root.folderUrl ||
        (root.folderToken && task.feishuRoot?.folderToken !== root.folderToken)) {
      throw new ServiceError(409, '该定时任务周期已关联其他飞书绑定或存储目录。');
    }
  }
  async discoverDefaultFeishuRoot(application) {
    if (!this.directories?.findDefaultRoot || this.store.setting('feishu')) return;
    const app = application ?? this.binding.applicationSnapshot();
    const settings = this.feishuSettings(app);
    if (settings.folderToken || settings.rootName !== DEFAULT_FEISHU_ROOT_NAME || this.store.setting(folderCacheKey(settings))?.owner) return;
    const root = await this.directories.findDefaultRoot(app);
    const currentApp = this.binding.applicationSnapshot();
    if (['appId', 'profile', 'ownerOpenId'].some(field => currentApp?.[field] !== app?.[field])) {
      throw new ServiceError(409, '飞书账号或应用已变化，请重新启动');
    }
    if (root && !this.store.setting('feishu') && !this.feishuSettings(app).folderToken) {
      this.store.saveSetting(folderCacheKey({ ...settings, rootName: root.rootName }), { folderToken: root.folderToken });
    }
  }
  prepareCloudRoot(task) {
    if (task.feishuRoot.folderToken) return;
    if (!(this.binding?.transport === 'openapi' && task.scheduled && task.briefing)) {
      const current = this.feishuSettings(task.feishuApp ?? { mode: 'default' });
      if (current.rootName === task.feishuRoot.rootName && current.folderToken) { task.feishuRoot = { ...current }; return; }
    }
    const key = folderCacheKey(task.feishuRoot), cached = this.store.setting(key);
    if (cached?.folderToken) { task.feishuRoot.folderToken = cached.folderToken; return; }
    if (cached?.owner && cached.owner !== task.id) throw new ServiceError(409, '目录创建结果尚待核对，请在“设置飞书根目录”提供已有文件夹链接后重试');
    task.feishuRoot.creationUncertain = Boolean(cached?.owner);
    if (!cached) this.store.saveSetting(key, { owner: task.id });
  }
  rememberCloudFolder(task, delivery) {
    if (!delivery.folderToken) return;
    if (task.feishuRoot.folderToken && delivery.folderToken !== task.feishuRoot.folderToken) throw new ServiceError(409, '交付目录与指定文件夹不一致，请在原会话核对');
    task.feishuRoot.folderToken = delivery.folderToken;
    delete task.feishuRoot.creationUncertain;
    if (!task.feishuRoot.folderUrl) this.store.saveSetting(folderCacheKey(task.feishuRoot), { folderToken: delivery.folderToken });
  }
  async createAuthorized(input, key, metadata = {}) {
    if (this.binding?.transport === 'openapi') {
      const pinned = metadata.scheduledFeishu;
      if (metadata.scheduled && ['daily', 'weekly'].includes(metadata.scheduled.kind) && !pinned?.root?.rootName) throw openApiActorUnknown();
      const application = pinned ? pinned.application : { ...this.binding.applicationSnapshot() };
      let blocked = false;
      try { await this.requireOpenApiActor(application); }
      catch (error) {
        if (!key || !metadata.scheduled || error?.status !== 428) throw error;
        this.assertOpenApiActor(application);
        blocked = true;
      }
      this.assertOpenApiActor(application);
      if (!blocked && !pinned && this.cloudOnly && !(key && this.store.request(key))) {
        await this.discoverDefaultFeishuRoot(application);
        this.assertOpenApiActor(application);
      }
      if (metadata.topicDigest && (this.topicDigest?.context().scope !== metadata.topicDigest.scope ||
        application.ownerOpenId !== metadata.digestOwner.openId || application.appId !== metadata.digestOwner.appId)) {
        throw new ServiceError(409, '飞书账号或存储位置已变化，请重新打开汇总');
      }
      return this.create(input, key, creationPermit, { ...metadata, openApiApplication: application, scheduledAuthorizationBlocked: blocked });
    }
    const scheduledApp = metadata.scheduled && key && this.binding?.applicationSnapshot?.();
    let bound;
    try { bound = this.cloudOnly ? await this.binding.requireBound() : null; }
    catch (error) {
      // Keep the scheduled occurrence available for the existing retry UI. Do
      // not run research or claim a cloud directory without personal consent.
      if (error?.status !== 428 || !sameScheduledAccount(scheduledApp, this.binding?.applicationSnapshot?.())) throw error;
      return this.create(input, key, creationPermit, { ...metadata, scheduledAuthorizationBlocked: true });
    }
    if (this.cloudOnly && !(key && this.store.request(key))) await this.discoverDefaultFeishuRoot();
    if (metadata.topicDigest && (this.topicDigest?.context().scope !== metadata.topicDigest.scope ||
      !bound?.openId || bound.openId !== metadata.digestOwner.openId || bound.appId !== metadata.digestOwner.appId)) {
      throw new ServiceError(409, '飞书账号或存储位置已变化，请重新打开汇总');
    }
    const task = this.create(input, key, creationPermit, metadata);
    if ((task.briefing || task.internal || task.topic?.window) && !task.notificationRecipient && bound?.openId) {
      task.notificationRecipient = bound.openId;
      task.notificationApp = { ...task.feishuApp, ...(bound.appId ? { appId: bound.appId } : {}) };
      this.store.save(task);
    }
    return task;
  }
  create(input, key, permit, metadata = {}) {
    const openApi = this.binding?.transport === 'openapi';
    if ((this.cloudOnly || openApi) && permit !== creationPermit) throw new ServiceError(428, '请先绑定飞书再启动调研');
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
      const task = this.require(prior.task_id);
      if (openApi) {
        if (metadata.scheduledFeishu) this.assertOpenApiOccurrence(task, metadata.scheduledFeishu);
        else this.assertOpenApiTaskActor(task);
      }
      return task;
    }
    if (data.internal?.workflowVersion === 1534) data.internal.research = { companies: [...new Set([...DEFAULT_COMPANIES, ...library(this.store, this.feishuSettings(), this.binding?.applicationSnapshot?.()).companies.map(c => c.name)])], dimensions: preferences(this.store).dimensions };
    const id = newId(); const now = new Date().toISOString();
    const application = metadata.openApiApplication ?? this.binding?.applicationSnapshot?.() ?? { mode: 'default' };
    const root = openApi && metadata.scheduledFeishu ? { ...metadata.scheduledFeishu.root } : this.feishuSettings(application);
    if (data.topic && !this.cloudOnly) throw new ServiceError(409, '专题追踪需要在 DSH 原生会话中运行，并将报告保存到飞书');
    if (data.analysis && !this.cloudOnly) throw new ServiceError(409, '友商分析需要在 DSH 原生会话中运行，并将报告保存到飞书');
    const sourceLibrary = data.analysis ? library(this.store, root, application) : null;
    if (data.analysis) {
      const missing = missingAnalysisSources(sourceLibrary, data.analysis.companies);
      if (missing.length) throw new ServiceError(409, `以下公司尚无全量信息报告：${missing.join('、')}，请先更新全量信息`);
    }
    const task = { id, topic: data.topic, industry: data.industry, analysis: data.analysis, analysisSources: sourceLibrary, analysisIndex: data.analysis ? analysisLibrary(this.store, root, application) : undefined, briefing: data.briefing, internal: data.internal, ...(metadata.topicDigest ? { topicDigest: metadata.topicDigest } : {}), ...(metadata.scheduled ? { scheduled: metadata.scheduled } : {}), feishuApp: application, cloudOnly: Boolean(this.cloudOnly), feishuRoot: root, autoUpload: this.researcher.transport === 'dsh-native' && this.publisher.kind === 'agent', ai: this.researcher.transport === 'dsh-native' ? { agent: 'dsh-native', configuration: 'host' } : this.aiSettings?.snapshot() ?? { agent: 'codex' }, direction: data.direction, sources: data.sources, prompt: data.prompt ?? promptFor(data.direction, data.sources, root.rootName, root.folderUrl), mode: this.mode, terminalMode: this.researcher.transport === 'pty', nativeSession: this.researcher.transport === 'dsh-native', status: 'queued', stage: 'queued', createdAt: now, updatedAt: now, runs: [], reports: [], report: null, draft: '', error: null, publication: { ...(this.publisher.kind === 'agent' ? { owner: 'agent' } : {}), target: this.publisher.kind === 'agent' ? 'feishu' : this.publisher.kind ?? (this.mode === 'demo' ? 'demo' : 'feishu'), status: 'pending', documentId: null, url: null, writtenBlocks: 0 } };
    if (task.topicDigest) {
      const { openId, appId } = metadata.digestOwner;
      task.notificationRecipient = openId;
      task.notificationApp = { ...application, ...(appId ? { appId } : {}) };
    }
    if (openApi && (task.briefing || task.internal || task.topic?.window)) {
      task.notificationRecipient = application.ownerOpenId;
      task.notificationApp = { ...application };
    }
    if (metadata.scheduledAuthorizationBlocked) {
      task.scheduledAuthorizationBlocked = true;
      task.status = 'failed';
      task.stage = 'research';
      task.error = scheduledAuthorizationError;
    }
    this.store.transaction(() => {
      this.store.save(task);
      if (task.topicDigest) this.topicDigest.claim(task);
      this.store.event(id, 'user', task.prompt);
      if (task.scheduledAuthorizationBlocked) this.store.event(id, 'error', scheduledAuthorizationError);
      if (key) this.store.saveRequest(key, serialized, id);
    });
    if (!task.scheduledAuthorizationBlocked) this.enqueue(id, 'research');
    metadata.onCreated?.(id);
    return this.require(id);
  }
  enqueue(id, stage) { if (this.closed) return; if(this.active.has(id)||this.queue.some(j=>j.id===id))return; this.queue.push({ id, stage }); queueMicrotask(() => this.drain()); }
  drain() {
    if(this.closed)return;
    while(this.queue.length){
      const {id,stage}=this.queue.shift();if(this.active.has(id))continue;
      const controller=new AbortController();this.active.set(id,{controller,promise:null});
      const promise=this.execute(id,stage,controller.signal).finally(()=>{this.cloudWrites.release(id);this.active.delete(id);this.drain();});
      this.active.get(id).promise=promise;
    }
  }

  async execute(id, stage, signal) {
    const t = this.require(id);
    const openApi = this.binding?.transport === 'openapi';
    if (openApi) {
      // A task can be recovered or run after its retry request has returned.
      // Verify before creating a run, preparing a directory or dispatching work.
      try {
        this.assertOpenApiWorkflow(t, stage);
        await this.requireOpenApiTaskActor(t);
        this.assertOpenApiActor(t.feishuApp);
        signal.throwIfAborted();
      } catch (error) {
        const authorizationBlocked = stage === 'research' && t.scheduled && error?.status === 428 &&
          sameOpenApiActor(t.feishuApp, this.binding.applicationSnapshot());
        const message = signal.aborted ? '执行已中断，已保留内容和记录' :
          authorizationBlocked ? scheduledAuthorizationError : (error?.message ?? '飞书授权未确认，任务未执行');
        if (stage === 'publish') {
          t.stage = 'publish'; t.publication.status = signal.aborted ? 'interrupted' : 'failed'; t.publication.error = message;
        } else {
          t.stage = 'research'; t.status = signal.aborted ? 'interrupted' : 'failed'; t.error = message;
          if (authorizationBlocked) t.scheduledAuthorizationBlocked = true;
        }
        this.save(t); this.event(id, 'error', message);
        return;
      }
    }
    try {
      if (stage === 'research') {
        const dispatchingRetry = t.nativeSession && Boolean(t.runs.length || t.nativeSessionId) &&
          Boolean(t.topicDigest || t.topic?.window || t.briefing?.kind === 'daily');
        if (openApi) delete t.scheduledAuthorizationBlocked;
        t.status = 'running'; t.stage = dispatchingRetry ? 'dispatch' : 'research'; t.error = null;
        t.mode = this.mode === 'native' && !t.nativeSession ? (t.mode ?? 'codex') : this.mode;
        const run = { id: newId(), ...(t.cloudOnly || openApi ? { feishuApp: t.feishuApp ?? { mode: 'default' } } : {}), startedAt: new Date().toISOString(), sessionId: null, status: 'running' }; t.runs.push(run); this.save(t);
        if (t.briefing) { t.briefingLibrary = this.store.setting(briefingKey(t)) ?? {}; t.industryLibrary = library(this.store, t.feishuRoot, t.feishuApp); }
        if (t.internal) { t.internalFolders = this.store.setting(internalFolderKey(t)) ?? {}; t.industryLibrary = library(this.store, t.feishuRoot, t.feishuApp); this.save(t); }
        if (t.industry) { t.industryLibrary = library(this.store, t.feishuRoot, t.feishuApp); this.save(t); }
        if (t.analysis) {
          t.analysisSources = library(this.store, t.feishuRoot, t.feishuApp);
          const missing = missingAnalysisSources(t.analysisSources, t.analysis.companies);
          if (missing.length) throw new Error(`以下公司尚无全量信息报告：${missing.join('、')}`);
          t.analysisIndex = analysisLibrary(this.store, t.feishuRoot, t.feishuApp);
          this.save(t);
        }
        if (t.cloudOnly) {
          if (openApi) this.assertOpenApiActor(t.feishuApp);
          else await this.binding.requireBound(t.feishuApp ?? { mode: 'default' });
          const pendingRoot = this.store.setting(folderCacheKey(t.feishuRoot));
          if (!this.directories && (this.researcher.transport !== 'dsh-native' ||
            (pendingRoot?.owner && !pendingRoot.folderToken && pendingRoot.owner !== t.id && !this.active.has(pendingRoot.owner)))) this.prepareCloudRoot(t);
          this.save(t);
        }
        const priorTerminalId = t.terminalId;
        if (t.topicDigest) {
          this.topicDigest.assertTask(t);
          this.topicDigest.assertSources(t);
          this.topicDigest.assertNativeIdle(priorTerminalId);
        }
        if (openApi) this.assertOpenApiActor(t.feishuApp);
        const report = await this.researcher.run(t, {
          signal,
          beforePrompt: openApi || t.topicDigest ? async () => {
            if (openApi) await this.requireOpenApiActor(t.feishuApp);
            if (t.topicDigest) {
              if (!await this.topicDigest.checkTaskOwner(t)) throw new ServiceError(428, '请恢复本次汇总绑定的飞书账号后重试');
              this.topicDigest.assertSources(t);
              this.topicDigest.assertNativeIdle(priorTerminalId);
              this.topicDigest.assertNativeIdle(t.terminalId);
            }
            if (openApi) this.assertOpenApiActor(t.feishuApp);
          } : undefined,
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
        signal.throwIfAborted();
        if (openApi) this.assertOpenApiActor(t.feishuApp);
        if (t.cloudOnly) {
          const delivery = agentDeliverySchema.parse(report.cloudDelivery);
          if (delivery.status !== 'published') throw new Error('未收到有效飞书报告链接');
          const latest=this.require(id);t.feishuRoot=latest.feishuRoot;t.industryLibrary=latest.industryLibrary??t.industryLibrary;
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
          t.publication = agentPublication(delivery); t.status = 'ready'; t.stage = 'done';
          run.status = 'completed'; run.endedAt = new Date().toISOString(); this.save(t);
          this.cloudWrites.release(id);
          if(t.briefing || t.topic?.window) await this.notifications?.send(id);
          if(t.internal) await this.internalNotifications?.send(id);
          this.event(id, 'system', t.internal ? '内部资料解析文档已保存到飞书；原始资料链接与解析结果可在历史记录或 AI 会话中查看。' : '报告已保存到飞书，可从首页报告卡片打开；原生会话可继续对话。'); return;
        }
        t.stage = 'report'; this.save(t);
        t.report = { ...reportSchema.parse(report), version: t.reports.length + 1, createdAt: new Date().toISOString() };
        t.reports.push(t.report); t.draft = t.report.markdown; t.status = 'ready'; run.status = 'completed'; run.endedAt = new Date().toISOString(); this.save(t);
      }
      signal.throwIfAborted();
      t.stage = 'publish'; t.publication.status = 'publishing'; t.publication.error = null; this.save(t);
      if (openApi) this.assertOpenApiActor(t.feishuApp);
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
      if (t.cloudOnly && this.require(id).queuedSave) return;
      const message = signal.aborted ? '执行已中断，已保留内容和记录' : (e.message ?? '任务执行失败');
      if (t.stage === 'publish') { t.publication.status = signal.aborted ? 'interrupted' : 'failed'; t.publication.error = message; }
      else { t.status = signal.aborted && !(this.closed && t.topicDigest) ? 'interrupted' : 'failed'; t.error = message; const run = t.runs.at(-1); if (run) { run.status = t.status; run.endedAt = new Date().toISOString(); if(t.nativeSession&&t.terminalId)run.failedTurnSequence=this.store.terminal(t.terminalId)?.turnSequence??0; } }
      if (t.cloudOnly) { const saved = this.require(id); if (saved.feishuRoot?.folderToken) t.feishuRoot = saved.feishuRoot; }
      this.save(t); this.event(id, 'error', message);
    }
  }
  retry(id, stage) {
    const t = this.require(id);
    const openApi = this.binding?.transport === 'openapi';
    if (openApi) {
      this.assertOpenApiWorkflow(t, t.queuedSave && this.queuedSaves ? 'research' : stage);
      this.assertOpenApiTaskActor(t);
    }
    if (t.topicDigest) {
      if (stage !== 'publish' && !t.queuedSave) this.topicDigest.prepareResearchRetry(t);
      else this.topicDigest.assertTask(t);
    }
    if (t.queuedSave && this.queuedSaves) return this.queuedSaves.retry(t);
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
      if (!openApi && t.scheduledAuthorizationBlocked) {
        if (!sameScheduledAccount(t.feishuApp, this.binding?.applicationSnapshot?.())) {
          throw new ServiceError(409, '请恢复该定时任务原飞书应用和账号的授权后重试');
        }
      } else if (!openApi && t.cloudOnly && !t.topicDigest && !t.topic) {
        const chosen = this.binding?.applicationSnapshot?.() ?? { mode: 'default' }, previous = t.feishuApp ?? { mode: 'default' };
        if (chosen.profile !== previous.profile || chosen.mode !== previous.mode || chosen.appId !== previous.appId) {
          if (t.runs.at(-1) && !t.runs.at(-1).feishuApp) t.runs.at(-1).feishuApp = previous;
          t.feishuApp = chosen; t.feishuRoot = this.feishuSettings(chosen);
          this.event(id, 'system', '本次重试使用当前已选的飞书应用，历史执行配置保留。');
        }
      }
      const latest = this.aiSettings?.snapshot();
      if (latest && latest.agent === (t.ai?.agent ?? 'codex')) t.ai = latest;
      t.status = 'queued'; t.stage = 'queued'; t.error = null;
    }
    this.save(t); this.event(id, 'system', stage === 'publish' ? '仅重试保存报告，复用已生成内容。' : t.cloudOnly ? '恢复原会话核对飞书交付，保留任务记录。' : '重新执行调研，保留上次会话与草稿。'); this.enqueue(id, stage); return this.require(id);
  }
  publishToFeishu(id, automatic = false) {
    const t = this.require(id);
    if (this.binding?.transport === 'openapi') {
      this.assertOpenApiWorkflow(t, 'publish');
      this.assertOpenApiTaskActor(t);
    }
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
  completeQueuedSave(t, delivery) {
    this.rememberCloudFolder(t, delivery);
    rememberTopic(this, t, delivery);
    this.rememberBriefing(t, delivery);
    this.rememberInternalMaterial(t, delivery);
    if (t.analysis) t.analysisReport = mergeAnalysisDelivery(this.store, t, delivery);
    t.publication = { ...agentPublication(delivery), owner: 'platform' };
    t.status = 'ready';
    t.stage = 'done';
    const run = t.runs.at(-1);
    if (run) { run.status = 'completed'; run.endedAt = new Date().toISOString(); }
    this.save(t);
    this.event(t.id, 'system', delivery.url ? '飞书保存和核对已完成。' : '本轮没有待写入的公司事实。');
  }
  rememberBriefing(t, delivery) {
    if (!t.briefing) return;
    assertDocumentAvailable(this,t);
    if (delivery.noUpdates && delivery.partial) throw new Error('资料缺口不能标记为全部无更新');
    if (delivery.status === 'published' && !delivery.noUpdates && !delivery.partial && (!delivery.libraryFolderToken || !delivery.manifestUrl || !delivery.companies?.length)) throw new Error('日报/周报尚未完成全量信息增量同步');
    const key=briefingKey(t), prior=this.store.setting(key) ?? {};
    if (prior.folderToken && delivery.reportFolderToken && prior.folderToken !== delivery.reportFolderToken) throw new Error('日报/周报子目录不一致');
    if (delivery.status === 'published' && !delivery.reportFolderToken) throw new Error('日报/周报交付缺少子目录');
    if (delivery.reportFolderToken) this.store.saveSetting(key,{...prior,rootFolderToken:t.feishuRoot.folderToken,folderToken:delivery.reportFolderToken});
  }
  rememberInternalMaterial(t, delivery) {
    if (!t.internal) return;
    assertDocumentAvailable(this,t);
    normalizeInternalDelivery(t,delivery);
    const key = internalFolderKey(t), prior = this.store.setting(key) ?? {};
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
  recordAgentDelivery(id, terminalId, input) {
    const t = this.require(id); if (t.terminalId !== terminalId || !t.report && !t.cloudOnly) return;
    if (this.binding?.transport === 'openapi') {
      // OpenAPI cloud work is completed by the verified platform save queue,
      // not by CLI receipts still present in older native sessions.
      if (t.cloudOnly || this.openApiStorage) return;
      try { this.assertOpenApiTaskActor(t); } catch { return; }
    }
    const delivery = agentDeliverySchema.parse(input);
    if (t.cloudOnly) {
      const meta = this.store.terminal(terminalId); if (!meta || delivery.requestId !== meta.deliveryRequestId) return;
      const run = t.runs.at(-1);
      const turnStart = Date.parse(meta.lastTurnStartedAt), turnEnd = Date.parse(meta.lastTurnCompletedAt), failedAt = Date.parse(run?.endedAt);
      // Native DSH Retry continues the existing session without executing retry()
      // here. Only reconcile a fresh successful turn after the failed run ended;
      // old receipts, cancellations and incomplete turns must remain failures.
      const nativeRetryCompleted = t.nativeSession && t.status === 'failed' && !this.active.has(id)
        && run?.status === 'failed' && run.terminalId === terminalId && run.sessionId === meta.sessionId
        && meta.agent === 'dsh-native' && meta.taskId === id
        && delivery.status === 'published' && meta.activity === 'waiting_input' && meta.lastTurnReason === 'completed'
        && [turnStart, turnEnd, failedAt].every(Number.isFinite)
        && Number(meta.turnSequence??0)>Number(run?.failedTurnSequence??0)
        && turnStart >= failedAt && turnEnd >= turnStart && turnEnd - turnStart <= RESEARCH_TIMEOUT_MS
        && JSON.stringify(delivery) !== meta.turnInitialDeliveryKey;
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
      // A legacy 10-minute timeout may have rejected a valid receipt containing
      // source timestamps. Recover only a completed, matching delivery within
      // the new 30-minute limit, never a cancelled or genuinely overdue run.
      const elapsed = Date.parse(meta.lastTurnCompletedAt) - Date.parse(run?.startedAt);
      if (!nativeRetryCompleted && !t.analysis && t.status === 'failed' && /超时|超过 30 分钟/.test(t.error ?? '') && meta.activity === 'waiting_input' && meta.lastTurnReason === 'completed' && elapsed >= 0 && elapsed <= RESEARCH_TIMEOUT_MS && delivery.status === 'published' && delivery.folderToken && (!t.industry || t.industry.companies.every(name => delivery.companies?.some(c => c.name === name)))) {
        t.status = 'ready'; t.error = null; run.status = 'completed'; run.endedAt = meta.lastTurnCompletedAt;
        this.event(id, 'system', '已核对原会话有效交付，完成时间未超过 30 分钟，恢复完成状态；未重新调研。');
      }
      if (nativeRetryCompleted) {
        t.status = 'ready'; t.stage = 'done'; t.error = null; t.publication = agentPublication(delivery);
        t.runs.push({ id: newId(), startedAt: meta.lastTurnStartedAt, endedAt: meta.lastTurnCompletedAt, sessionId: meta.sessionId, terminalId,
          ...(t.feishuApp ? { feishuApp: t.feishuApp } : {}), status: 'completed' });
        this.save(t); this.event(id, 'agent-delivery', t.publication);
        this.event(id, 'system', '已核对原生会话重试后的有效交付，任务状态已同步完成；未重新调研。');
        this.cloudWrites.release(id);
        if (t.briefing || t.topic?.window) void this.notifications?.send(id).catch(() => {});
        if (t.internal) void this.internalNotifications?.send(id).catch(() => {});
        return;
      }
      if ((t.briefing || t.internal || t.topic?.window) && delivery.status === 'published') t.publication = agentPublication(delivery);
      this.store.save(t); if (t.status !== 'ready') return;
    }
    if (t.publication.status === 'not_requested' || t.publication.requestId && delivery.requestId !== t.publication.requestId) return;
    const publication = agentPublication(delivery);
    if (JSON.stringify(t.publication) === JSON.stringify(publication)) return;
    t.publication = publication; t.stage = delivery.status === 'published' ? 'done' : 'agent_delivery';
    this.save(t);
    this.event(id, 'agent-delivery', publication);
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
    else { const index = this.queue.findIndex(x => x.id === id); if (index < 0) throw new ServiceError(409, '任务当前未在执行'); this.queue.splice(index, 1); t.status = 'interrupted'; t.stage = 'queued'; this.save(t); }
    return this.require(id);
  }
  recover() {
    const notificationsToRetry = [];
    const openApiCutover = this.binding?.transport === 'openapi' && this.openApiStorage;
    for (const t of this.store.list()) {
      try{assertDocumentAvailable(this,t);}catch{continue;}
      if(t.topic){try{assertTopicAvailable(this,t.topic,t.feishuRoot,t.feishuApp);}catch{continue;}}
      if((t.briefing||t.internal||t.topic?.window)&&t.notification?.status==='sending'){t.notification={...t.notification,status:'failed',error:'服务重启，通知结果待核对；报告已保留，可重试通知。'};this.store.save(t);}
      if (t.status === 'running' && this.queuedSaves?.recover(t)) continue;
      if (openApiCutover && !t.queuedSave && ['waiting_agent', 'awaiting_authorization', 'publishing'].includes(t.publication?.status)) {
        // This is not a cancellation receipt or proof that no cloud write
        // occurred. Retain all old request metadata/fences; stop advertising
        // the old upload as active, and never enqueue it under a new grant.
        t.publication = { ...t.publication, status: 'failed', legacyUncertain: true,
          error: '旧会话上传结果尚待核对，报告和历史已保留；不会自动重新上传。' };
        this.save(t);
      }
      if (t.status === 'queued') this.enqueue(t.id, 'research');
      else if (t.status === 'running' && t.topicDigest) {
        t.status = 'failed'; t.error = '工作台重启导致汇总会话中断，将复用原会话重试';
        const run = t.runs.at(-1);
        if (run) { run.status = 'interrupted'; run.endedAt = new Date().toISOString(); }
        this.save(t);
      }
      else if (t.status === 'running') { t.status = 'interrupted'; t.error = t.cloudOnly ? '服务重启导致调研中断，任务与会话已保留，请先核对飞书文档后重试' : '服务重启导致调研中断，已保留草稿与会话，请重试'; const run = t.runs.at(-1); if (run) run.status = 'interrupted'; this.save(t); this.event(t.id, 'system', t.error); }
      else if (t.report && t.publication.owner === 'agent' && t.publication.requestId && t.publication.status === 'publishing') { t.publication.status = 'failed'; t.publication.error = '服务重启导致上传中断，报告已保留，请点击重试上传，由 Agent 先核对已有文档。'; this.save(t); }
      else if (!openApiCutover && t.report && t.autoUpload && t.publication.status === 'not_requested') this.enqueue(t.id, 'publish');
      else if (!openApiCutover && t.report && ['publishing', 'pending'].includes(t.publication.status)) this.enqueue(t.id, 'publish');
      if (t.scheduled && (t.briefing || t.topic?.window) && t.status === 'ready' && t.publication?.status === 'published' && t.notification?.status !== 'sent') notificationsToRetry.push(t.id);
    }
    for (const id of notificationsToRetry) void this.notifications?.send(id).catch(() => {});
  }
  async close() { this.closed = true; this.cloudWrites.close(); const jobs = [...this.active.values()]; for (const j of jobs) j.controller.abort(); await Promise.allSettled([...jobs.map(j => j.promise), this.queuedSaves?.close(), this.topicDigest?.close(), this.legacyFeishuPublish?.close()]); await this.notifications?.close(); await this.internalNotifications?.close(); await this.topicDeletions?.close(); await this.internalReconciliation?.close(); await this.documentDeletions?.close(); this.bus.removeAllListeners(); }
}
