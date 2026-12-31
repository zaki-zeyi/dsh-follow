import { workspacePath } from './native-workspace-path.mjs';
import { canContinue, freshContinuation } from './native-progress.mjs';
import { handoffPrompt } from './agent-handoff.mjs';
import { observeResearch } from './research-trace.mjs';
import { modelFailure, modelHttpStatus, modelSignal } from './health-metrics.mjs';
import { modelIssue, turnErrorCode } from './native-model-failure.mjs';
import { mkdirSync, realpathSync, writeFileSync, readFileSync, existsSync, copyFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { newId } from './store.mjs';
import { executionPrompt, parseReport } from './report.mjs';
import { uploadPrompt } from './upload-prompt.mjs';
import { parseAgentDelivery } from './agent-delivery.mjs';
import { cloudPrompt, waitCloudDelivery, RESEARCH_TIMEOUT_MS } from './cloud-research.mjs';
import { ServiceError } from './service.mjs';
import { prepareLarkAgent } from './lark-agent-files.mjs';

const workspaceTitle = 'dsh-follow';

// The host owns model credentials, tools, message history and Agent lifetime.
export class NativeSessions {
  agentHandoff = true;
  constructor(store, host, { workRoot, pollMs = 200, paused = false } = {}) {
    this.paused = paused;
    this.turnTraces = new Map();
    this.store = store; this.host = host; this.workRoot = workRoot; this.bySession = new Map(); this.boundSessionIds = new Set(); this.closed = false;
    this.pollMs = pollMs;
    this.pendingDeliveries = new Map();
    this.turnWaiters = new Map();
    this.pollStats = {checks:0, maxMs:0};
    const index = store.nativeSessionIndex?.() ?? store.terminalList().filter(meta => meta.agent === 'dsh-native');
    for (const meta of index) this.indexTerminal(meta);
    this.disposeEvent = host.on('session/event', (session, event) => this.observeEvent(String(session.id), event));
  }
  // Keep the event routing index independent of the much smaller set of pending receipts.
  indexTerminal({sessionId, id}) {
    const ids = this.bySession.get(sessionId) ?? [];
    if (ids.length) {
      this.stopWatching(ids.at(-1));
      this.turnTraces.delete(ids.at(-1));
    }
    ids.push(id);
    this.bySession.set(sessionId, ids);
  }
  get(id) { const meta = this.store.terminal(id); if (!meta || meta.agent !== 'dsh-native') throw new ServiceError(404, '宿主会话绑定不存在'); return meta; }
  async workspace(probe = {}) {
    probe.step='registry';
    const registry = this.host.workspaceRegistry;
    probe.registryReady=typeof registry?.get==='function' && typeof registry?.create==='function';
    if (!registry?.get || !registry?.create) throw Object.assign(new ServiceError(503, '宿主未提供工作区注册服务，无法绑定插件会话'),{code:'workspace/not-ready'});
    if (this.workspacePromise) return this.workspacePromise;
    // The host can remove or replace a registration while the plugin stays loaded.
    const cached = this.cachedWorkspace;
    if (cached && registry.get(cached.id) === cached &&
        workspacePath(registry,cached) === this.cachedPath) return cached;
    const saved = this.store.setting('native-workspace');
    const savedId = cached?.id ?? saved?.id;
    this.cachedWorkspace = null;
    this.workspacePromise = (async () => {
      probe.step='directory';
      const path = resolve(this.workRoot, 'workspace');
      if (!probe.lookupOnly) mkdirSync(path, { recursive: true });
      // Native DSH uses realpath for its registry. Never select by title or by
      // the session cwd. A stale id can now point at a different workspace.
      const canonical = realpathSync.native(path);
      const matches = directory => directory === path || directory === canonical;
      probe.step='registry';
      let workspace;
      probe.lookup = savedId ? 'missing' : 'no_id';
      probe.registrationPresent = false;
      if (savedId) {
        try {
          const candidate = registry.get(savedId);
          if (candidate) {
            probe.registrationPresent = true;
            if (candidate.id !== savedId) probe.lookup = 'id_mismatch';
            else if (!matches(workspacePath(registry,candidate))) probe.lookup = 'path_mismatch';
            else if (saved?.path !== undefined && !matches(saved.path)) probe.lookup = 'saved_path_mismatch';
            else {
              probe.lookup = 'matched';
              workspace = candidate;
            }
          }
        } catch { probe.lookup = 'unavailable'; }
      }
      if (workspace) probe.registerResult='reused';
      else {
        // After an unclassified rejection only re-read the registry. Never
        // repeat a write whose effect the host has not confirmed.
        if (probe.lookupOnly) throw probe.originalError;
        probe.step='register';
        const started=Date.now();
        probe.registerResult='rejected';
        try {
          workspace=await registry.create(path, workspaceTitle);
          probe.registerResult=workspace?.id ? 'registered' : workspace == null ? 'empty' : 'missing_id';
        } finally { probe.registerMs=Date.now()-started; }
      }
      if (!workspace?.id) throw Object.assign(new ServiceError(503,'宿主工作区尚未就绪，请稍后重试'),{code:'workspace/not-ready'});
      probe.step='validate';
      const directory=workspacePath(registry,workspace);
      probe.pathSource=workspace.defaultEnvironmentId===undefined?'path':'environment';
      if (!matches(directory)) throw Object.assign(new ServiceError(503,'宿主返回的工作区目录不匹配，已停止接入。'),{code:'workspace/path-mismatch'});
      // create() reuses the canonical path without changing an existing title.
      // Rename the same host record so upgrades retain its ID and sessions.
      if (workspace.title !== workspaceTitle) {
        probe.step='rename';
        if (!workspace.setTitle) throw Object.assign(new ServiceError(503, '宿主不支持工作区更名，请更新 DSH 后重试'),{code:'workspace/unsupported'});
        await workspace.setTitle(workspaceTitle);
      }
      probe.step='persist';
      if (workspacePath(registry,workspace)!==directory) throw Object.assign(new ServiceError(503,'宿主工作区目录已变更，请重新连接。'),{code:'workspace/path-mismatch'});
      this.store.saveSetting('native-workspace', { id: workspace.id, path: directory, title: workspace.title });
      this.cachedPath=directory;
      this.cachedWorkspace = workspace;
      return workspace;
    })().finally(() => { this.workspacePromise = null; });
    return this.workspacePromise;
  }
  async bindSession(sessionId,probe = {}) {
    const workspace = await this.workspace(probe);
    probe.step='attach';
    if (!workspace.sessionIds.includes(sessionId)) await workspace.attachSession(sessionId);
    this.boundSessionIds.add(String(sessionId));
    return workspace;
  }
  ownsBoundSession(sessionId) { return this.boundSessionIds.has(sessionId); }
  async createHostSession(onCreated) {
    const workspace = await this.workspace();
    const create = workspaceId => this.host.sessionController.create({ workspaceId, agentPreset: 'standard' });
    let created;
    try {
      created = await create(workspace.id);
    } catch (error) {
      // Only this failure is guaranteed to occur before the host creates a session.
      if (error?.code !== 'workspace/not-found' || error.details?.workspaceId !== workspace.id) throw error;
      const replacement = await this.workspace();
      if (replacement.id === workspace.id) throw error;
      created = await create(replacement.id);
    }
    onCreated?.(created.sessionId);
    const bound = await this.bindSession(created.sessionId);
    return { ...created, workspaceId: bound.id };
  }
  async reconcileWorkspace(probe = {}) {
    await this.workspace(probe);
    probe.step='load_sessions';
    const sessions = new Set(this.bySession.keys());
    for(const plan of Object.values(this.store.setting('topic-schedules')??{}))if(plan.sessionId)sessions.add(plan.sessionId);
    const schedule = this.store.setting('briefing-schedule'); if (schedule?.sessionId) sessions.add(schedule.sessionId);
    const failures = [];
    for (const sessionId of sessions) {
      try {
        const workspace = await this.bindSession(sessionId,probe);
        probe.step='persist';
        for (const id of this.bySession.get(sessionId) ?? []) {
          const meta = this.get(id);
          if (meta.workspaceId === workspace.id && !meta.workspaceBindingError) continue;
          meta.workspaceId = workspace.id; delete meta.workspaceBindingError; this.store.saveTerminal(meta);
        }
      } catch (error) {
        probe.failureStep=probe.step;
        probe.attachError=error;
        probe.step='persist';
        failures.push(sessionId);
        for (const id of this.bySession.get(sessionId) ?? []) {
          const meta = this.get(id);
          meta.workspaceBindingError = '原会话工作目录不匹配或已不可访问，工作区归属未更改'; this.store.saveTerminal(meta);
        }
      }
    }
    const workspace = await this.workspace(probe);
    probe.step='persist';
    probe.unbound=failures.length;
    this.store.saveSetting('native-workspace', {
      id: workspace.id, path: workspacePath(this.host.workspaceRegistry, workspace),
      title: workspace.title, unboundSessionIds: failures,
    });
    return workspace;
  }
  workspaceState() {
    const saved = this.store.setting('native-workspace');
    if (!saved) return null;
    const workspace = this.host.workspaceRegistry?.get(saved.id);
    return { ...saved, sessionIds: workspace ? [...workspace.sessionIds] : [] };
  }
  async create(task, repair) {
    const prior = task.terminalId ? this.store.terminal(task.terminalId) : null;
    const id = newId(), cwd = resolve(this.workRoot, task.id); mkdirSync(cwd, { recursive: true });
    if (repair && (task.nativeSessionId !== repair.sessionId || prior?.sessionId !== repair.sessionId ||
        prior.taskId !== task.id || prior.agent !== 'dsh-native'))
      throw new ServiceError(409,'原报告会话已变更，请刷新后重试');
    const fresh = !repair && this.queuedSaving && modelIssue(this.store, task, prior)?.fresh;
    const retained = fresh ? null : prior?.agent === 'dsh-native' ? prior.sessionId : task.nativeSessionId;
    const created = retained ? null : await this.createHostSession(sessionId => {
      // Switch an existing binding only after the replacement is fully prepared.
      if (fresh) return;
      // Keep the link even if subsequent host binding or agent setup fails.
      task.nativeSessionId = sessionId;
      if (this.store.get(task.id)) this.store.save(task);
    });
    const sessionId = created?.sessionId ?? retained;
    const workspace = await this.bindSession(sessionId);
    if (created) {
      // Set the host title before the first prompt and keep the user's title on resume.
      try {
        await this.host.sessionController.rename?.({ sessionId, title: task.direction });
      } catch (error) {
        this.store.runtimeLog('native.session.rename.failed', { taskId: task.id, code: error?.code ?? 'SESSION_RENAME_FAILED' }, 'warn');
      }
    }
    const resolved = await this.host.sessionController.resolveAgent(sessionId);
    if (!resolved.agent) throw new ServiceError(503, '无法恢复宿主 DSH 会话，历史记录已保留');
    if (created || !prior || prior.agent !== 'dsh-native') this.host.permissionPresets.set(resolved.agent.session, 'danger-full-access');
    const meta = { id, taskId: task.id, agent: 'dsh-native', sessionId, workspaceId: workspace.id, agentPreset: created?.agentPreset ?? prior?.agentPreset, cwd, reportPath: resolve(cwd, `report-${id}.json`), promptPath: resolve(cwd, `prompt-${id}.txt`), status: 'running', activity: 'waiting_input', workflow: 'manual-upload', createdAt: new Date().toISOString() };
    if (task.cloudOnly) { meta.workflow = 'cloud-only'; meta.targetFolderToken = task.feishuRoot.folderToken; meta.reportPath = undefined; meta.deliveryRequestId = newId(); meta.deliveryPath = resolve(cwd, `delivery-${meta.deliveryRequestId}.json`); }
    if (task.cloudOnly && this.agentHandoff) {
      meta.agentHandoff = true;
      if (this.guardStorage) meta.storageGuard = { taskId:task.id, terminalId:id, requestId:meta.deliveryRequestId,
        endpointFile:resolve(this.workRoot, 'briefing-endpoint.json'), profile:task.feishuApp?.profile };
      delete meta.promptPath;
    } else if (task.cloudOnly && this.queuedSaving) {
      meta.queuedSavePath = resolve(cwd, 'queued-save-client.mjs');
      meta.queuedSaveConfig = resolve(cwd, `queued-save-${id}.json`);
      copyFileSync(new URL('./queued-save-client.mjs', import.meta.url), meta.queuedSavePath);
      writeFileSync(meta.queuedSaveConfig, JSON.stringify({ taskId: task.id, terminalId: id,
        requestId: meta.deliveryRequestId, diagnostics: Boolean(this.store.telemetry), endpointFile: resolve(this.workRoot, 'briefing-endpoint.json') }));
    } else if(task.cloudOnly){meta.writeClientPath=resolve(cwd,'cloud-write-client.mjs');meta.writeConfigPath=resolve(cwd,`cloud-write-config-${id}.json`);meta.writeGuard={taskId:task.id,terminalId:id,requestId:meta.deliveryRequestId,endpointFile:resolve(this.workRoot,'briefing-endpoint.json'),leasePath:resolve(cwd,`write-lease-${id}.json`),operationDirectory:resolve(cwd,`write-operations-${id}`)};mkdirSync(meta.writeGuard.operationDirectory,{recursive:true});copyFileSync(new URL('./cloud-write-client.mjs',import.meta.url),meta.writeClientPath);writeFileSync(meta.writeConfigPath,JSON.stringify(meta.writeGuard));}
    prepareLarkAgent(meta, this.larkCommand);
    if (!meta.agentHandoff) writeFileSync(meta.promptPath, task.cloudOnly ? cloudPrompt(task, meta) : `${executionPrompt(task)}\n\n请将完整报告 JSON 保存到 ${meta.reportPath}。本轮只生成报告，完成后立即结束当前轮次并等待用户新要求，不重复调研。平台会在本轮结束后自动发送保存指令；收到该独立指令后再执行保存或授权。`);
    if (fresh) {
      if (!modelIssue(this.store, this.store.get(task.id), this.get(prior.id))?.fresh)
        throw new ServiceError(409, '原会话状态已变化，请核对后重试');
      task.nativeSessionId = sessionId;
    }
    this.store.saveTerminal(meta); this.indexTerminal(meta); return meta;
  }
  async send(id, text, requestId = newId()) {
    const meta = this.get(id); meta.activity = 'working'; meta.lastTurnReason = null; meta.lastTurnErrorCode = null; meta.modelCategory = null; meta.lastTurnCompletedAt = null; this.turnTraces.delete(id);
    if (this.store.telemetry) observeResearch(meta,{type:'turn/start'});
    else delete meta.researchTrace;
    meta.lastSubmittedAt = new Date().toISOString(); this.store.saveTerminal(meta);
    this.watchActive(meta);
    try {
      const receipt = await this.host.sessionController.prompt({ sessionId: meta.sessionId, requestId, mode: 'queue', content: [{ type: 'text', text }], clientTimeZone: 'Asia/Shanghai' }, new AbortController().signal);
      if (receipt?.accepted === false) throw new Error('Host rejected prompt');
    } catch (cause) {
      const latest = this.get(id);
      this.stopWatching(id);
      latest.activity = 'waiting_input';
      this.store.saveTerminal(latest);
      throw Object.assign(new ServiceError(503, '宿主会话未接受指令，请检查 DSH 模型配置后重试'), { cause });
    }
  }
  cancel(id) { this.host.sessionController.cancel({ sessionId: this.get(id).sessionId }); }
  observeEvent(sessionId, event) {
    if (this.paused) return;
    const bindings = this.bySession.get(sessionId);
    const id = bindings?.at(-1); if (!id || this.closed) return;
    const traceEvent=this.store.telemetry && ['turn/start','request/context','request/header','tool/call','tool/result','step/start','assistant/attempt','assistant/message'].includes(event.type);
    if (!traceEvent && event.type!=='turn/start' && event.type!=='turn/end') return;
    const meta = this.get(id);
    if (traceEvent) {
      try {
        meta.researchTrace=this.turnTraces.get(id) ?? meta.researchTrace;
        // A published receipt can arrive before turn/end.
        if (observeResearch(meta,event)) this.store.saveTerminal(meta);
        this.turnTraces.set(id,meta.researchTrace);
      } catch { /* Optional diagnostics. */ }
      if (event.type !== 'turn/start') return;
    }
    if (event.type === 'turn/start') {
      // A real new turn in the same serial host session confirms that older
      // bindings are no longer writing, even if their turn/end event was lost.
      for (const priorId of bindings) {
        if (priorId === id) continue;
        const prior = this.get(priorId);
        if (prior.activity !== 'working') continue;
        prior.activity = 'waiting_input'; prior.lastTurnReason = 'superseded';
        prior.lastTurnCompletedAt = new Date().toISOString();
        this.store.saveTerminal(prior);
      }
      // Host-side Retry does not call send(). Clear the previous failed turn too,
      // and remember which receipt predates this turn so it cannot revive a task.
      meta.activity = 'working'; meta.lastTurnReason = null; meta.lastTurnErrorCode = null; meta.modelCategory = null; meta.lastTurnCompletedAt = null;
      delete meta.receiptTrace;
      delete meta.modelHttpStatus;
      delete meta.modelErrorSource;
      delete meta.modelSignal;
      const selected=this.store.setting('workbench-model');
      meta.routeRevision=selected?.routeRevision ?? selected?.revision ?? null;
      meta.turnSequence = (meta.turnSequence ?? 0) + 1;
      meta.lastTurnStartedAt = new Date().toISOString();
      meta.turnInitialDeliveryKey = null;
      if (meta.deliveryPath) {
        try { meta.turnInitialDeliveryKey = JSON.stringify(parseAgentDelivery(readFileSync(meta.deliveryPath, 'utf8'), meta.agentHandoff ? this.store.get(meta.taskId) : undefined)); }
        catch { /* No valid receipt at the start of this turn. */ }
      }
    }
    else if (event.type === 'turn/end') {
      meta.researchTrace=this.turnTraces.get(id) ?? meta.researchTrace;
      this.turnTraces.delete(id);
      const reason=event.data?.reason;
      meta.activity = 'waiting_input';
      meta.lastTurnReason = reason?.kind;
      meta.lastTurnCompletedAt = new Date().toISOString();
      // Store a fixed category even when optional telemetry is disabled.
      meta.modelHttpStatus=reason?.kind==='error' ? modelHttpStatus(reason.error) : undefined;
      meta.lastTurnErrorCode = turnErrorCode(reason);
      const failure=reason?.kind==='error' ? modelFailure(reason.error) : undefined;
      meta.modelCategory=failure?.category ?? null;
      meta.modelErrorSource=failure?.source;
      meta.modelSignal=failure && this.store.telemetry ? modelSignal(reason.error) : undefined;
    }
    else return;
    this.store.saveTerminal(meta);
    if (event.type === 'turn/start') this.watchActive(meta);
    else {
      this.turnWaiters.get(id)?.();
      if (meta.deliveryRequestId) this.observeDeliveries(id);
    }
    if (event.type === 'turn/end' && meta.deliveryRequestId && !meta.agentHandoff) {
      // A receipt may have been observed while the turn was still working.
      // Reconcile it again now that completion is known, even if its bytes match.
      const latest = this.get(id);
      const accepted = latest.queuedSavePath && this.store.get(meta.taskId)?.queuedSave?.requestId === latest.deliveryRequestId;
      if (!accepted && (!latest.delivery || latest.delivery.requestId !== latest.deliveryRequestId || latest.delivery.status === 'publishing')) {
        this.onDelivery?.(meta.taskId, id, { requestId: latest.deliveryRequestId, status: 'failed', error: latest.queuedSavePath
          ? '本轮结束前未向平台提交增量，请在工作台重试。'
          : meta.workflow === 'cloud-only' ? '本轮飞书交付未完成，请在原生会话核对后重试；任务记录已保留。' : '本轮宿主会话已结束但未交付有效上传结果；报告已保留，请在原生会话核对后重试上传。' });
      }
    }
    this.onActivity?.(meta.taskId);
  }
  queueUpload(task, requestId) {
    const meta = this.get(task.terminalId);
    prepareLarkAgent(meta, this.larkCommand);
    if (meta.activity !== 'waiting_input') throw new ServiceError(409, '宿主会话正在处理其他要求，请等待本轮结束后上传');
    const markdownName = `upload-report-${requestId}.md`;
    writeFileSync(resolve(meta.cwd, markdownName), `# ${task.report.title}\n\n${task.report.summary}\n\n${task.report.markdown}\n\n## 数据来源\n${task.report.sources.map(s => `${s.id} · ${s.title}\n${s.url}\n${s.excerpt}`).join('\n\n')}`);
    Object.assign(meta, { deliveryRequestId: requestId, deliveryPath: resolve(meta.cwd, `delivery-${requestId}.json`), qrPath: resolve(meta.cwd, `feishu-auth-${requestId}.png`), deliveryKey: null, delivery: null, pendingPromptPath: resolve(meta.cwd, `upload-prompt-${requestId}.txt`) });
    writeFileSync(meta.pendingPromptPath, uploadPrompt(task, meta, requestId, markdownName)); this.store.saveTerminal(meta); return meta;
  }
  dispatchPending(id) {
    const meta = this.get(id); if (!meta.pendingPromptPath) return;
    const path = meta.pendingPromptPath; meta.pendingPromptPath = null; this.store.saveTerminal(meta);
    void this.send(id, `请读取 ${path}，按照该文件中的用户上传要求执行。本次只上传已有报告，不重新调研。`).catch(() => this.onDelivery?.(meta.taskId, id, { requestId: meta.deliveryRequestId, status: 'failed', error: '宿主会话未接受上传指令，报告已保留，请重试。' }));
  }
  // The active researcher owns its turn. Usually turn/end wakes it immediately,
  // with a short fallback only while that researcher is actually waiting.
  waitForTurn(id, signal) {
    signal.throwIfAborted();
    if (this.closed) throw new ServiceError(503, '工作台正在关闭');
    return new Promise(resolve => {
      const wake = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', wake);
        this.turnWaiters.delete(id);
        resolve();
      };
      const timer = setTimeout(wake, this.pollMs);
      this.turnWaiters.set(id, wake);
      signal.addEventListener('abort', wake, {once:true});
    });
  }
  stopWatching(id) {
    clearTimeout(this.pendingDeliveries.get(id)?.timer);
    this.pendingDeliveries.delete(id);
  }
  watchActive(meta) {
    this.stopWatching(meta.id);
    // Modern handoffs are read by waitHandoff, after the turn completes.
    if (!meta.agentHandoff && meta.deliveryRequestId && meta.deliveryPath)
      this.watchDelivery(meta.id, this.pollMs);
  }
  watchDelivery(id, delay) {
    if (this.closed) return;
    this.stopWatching(id);
    const timer = setTimeout(() => {
      if (!this.store.telemetry) return this.checkDelivery(id);
      const start=performance.now();
      try { this.checkDelivery(id); }
      finally {
        this.pollStats.checks++;
        this.pollStats.maxMs=Math.max(this.pollStats.maxMs,Math.ceil(performance.now()-start));
      }
    }, delay);
    timer.unref();
    this.pendingDeliveries.set(id, {timer, delay});
  }
  // Called once during service recovery, using the existing task snapshot.
  restoreDelivery(task) {
    if (!task.nativeSession || !task.terminalId) return;
    if (!canContinue(task) && !(task.report && task.publication?.owner === 'agent' &&
        ['failed','awaiting_authorization','publishing'].includes(task.publication.status))) return;
    this.checkDelivery(task.terminalId, false, task);
  }
  observeDeliveries(completedId) {
    if (completedId) this.checkDelivery(completedId, true);
    else for (const id of [...this.pendingDeliveries.keys()]) this.checkDelivery(id);
  }
  checkDelivery(id, turnEnded = false, restoredTask) {
    const previous = this.pendingDeliveries.get(id);
    this.stopWatching(id);
    if (this.closed || this.paused) return;
    const meta = this.store.terminal(id);
    if (!meta?.deliveryRequestId || !meta.deliveryPath || this.bySession.get(meta.sessionId)?.at(-1) !== id) return;
    const task = restoredTask ?? this.store.get(meta.taskId);
    if (task?.terminalId !== id || task.id !== meta.taskId) return;
    // An interrupted turn persisted as working is not an active host turn.
    if (restoredTask && meta.activity === 'working' && task.cloudOnly) return;
    const ended = Date.parse(meta.lastTurnCompletedAt);
    const continuation = meta.activity === 'waiting_input' && meta.lastTurnReason === 'completed' &&
      freshContinuation(task, meta, ended);
    if (meta.agentHandoff && (!continuation || meta.reviewedTurn === meta.turnSequence)) return;
    const working = meta.activity === 'working';
    const retry = () => {
      // A delayed or partially written file needs a local recheck, not a new
      // research attempt. Never keep a lost turn on the fast timer forever.
      const since = working ? Date.parse(meta.lastTurnStartedAt ?? meta.lastSubmittedAt) : ended;
      if (Date.now() - since > RESEARCH_TIMEOUT_MS || !Number.isFinite(since)) return;
      if (working) this.watchDelivery(id, this.pollMs);
      else if (continuation || (!task.cloudOnly && meta.lastTurnReason === 'completed'))
        this.watchDelivery(id, previous ? Math.min(30_000, previous.delay * 2) : this.pollMs);
    };
    let receipt;
    try {
      const text = readFileSync(meta.deliveryPath, 'utf8');
      if (text.length > 524288) return retry();
      receipt = parseAgentDelivery(text, meta.agentHandoff ? task : undefined);
    } catch { return retry(); }
    const key = JSON.stringify(receipt);
    if (receipt.requestId !== meta.deliveryRequestId || (continuation && meta.turnInitialDeliveryKey === key)) return retry();
    const changed = key !== meta.deliveryKey;
    if (changed) {
      meta.deliveryKey = key;
      meta.delivery = receipt;
      this.store.saveTerminal(meta);
    }
    // The previous run may still be unwinding when a successful host retry
    // finishes. Keep only this receipt pending until it can be reconciled.
    const completedRetry = continuation && receipt.status === 'published';
    if (completedRetry && this.isTaskActive?.(task.id)) return retry();
    if (changed || turnEnded || completedRetry) this.onDelivery?.(meta.taskId, id, receipt);
    if (receipt.status === 'publishing' || receipt.status === 'awaiting_authorization') retry();
  }
  close() {
    this.closed = true;
    this.disposeEvent?.();
    this.turnTraces.clear();
    for (const id of this.pendingDeliveries.keys()) this.stopWatching(id);
    for (const wake of this.turnWaiters.values()) wake();
  }
}

export class NativeResearcher {
  transport = 'dsh-native';
  constructor(sessions, { timeoutMs = RESEARCH_TIMEOUT_MS, legacy } = {}) { this.sessions = sessions; this.timeoutMs = timeoutMs; this.legacy = legacy; }
  async run(task, { signal, terminal, session, checkpoint, beforePrompt, beforeSupplement, onPromptAccepted, repair }) {
    if (!task.nativeSession && this.legacy) return this.legacy.run(task, { signal, terminal, session, checkpoint });
    const meta = await this.sessions.create(task, repair); terminal(meta.id); session(meta.sessionId);
    const cancel = () => { try { this.sessions.cancel(meta.id); } catch {} }; signal.addEventListener('abort', cancel, { once: true });
    try {
      if (beforePrompt) await beforePrompt();
      signal.throwIfAborted();
      const retry = onPromptAccepted ? '这是对同一任务的重试。' : '';
      const body = meta.agentHandoff ? handoffPrompt(task, meta, this.sessions.store) : `请读取 ${meta.promptPath}，按照该文件中的本次用户${task.internal ? '内部资料解析' : '调研'}任务执行。${retry}`;
      const text = repair
        ? ['请沿用本会话的已有资料，针对上次失败自动重试这份报告。核对已有交付，避免重复写入。',repair.note,body].join('\n\n')
        : body;
      await this.sessions.send(meta.id,text,repair?.requestId);
      onPromptAccepted?.();
      if (task.cloudOnly) return await waitCloudDelivery(this.sessions, meta, { signal, timeoutMs: this.timeoutMs, beforeSupplement });
      const start = Date.now(); let previous, invalid, report;
      while (Date.now() - start <= this.timeoutMs) {
        signal.throwIfAborted();
        if (existsSync(meta.reportPath)) {
          const text = readFileSync(meta.reportPath, 'utf8');
          if (text !== previous) { previous = text; checkpoint(text); try { report = parseReport(text); } catch (error) { invalid = error; } }
        }
        const state = this.sessions.get(meta.id);
        if (state.lastTurnReason === 'error') throw new Error('宿主 DSH 会话本轮执行失败，请在原生会话查看详情或修正模型配置后重试；会话和草稿已保留');
        if (report && state.activity === 'waiting_input') return report;
        if (state.lastTurnCompletedAt && state.lastTurnReason !== 'error') throw invalid ?? new Error('本轮会话已结束，但未生成完整报告；请查看原生会话或重试，历史记录已保留');
        await this.sessions.waitForTurn(meta.id, signal);
      }
      cancel(); throw Object.assign(new Error('等待宿主会话报告超时；会话与草稿已保留'),{code:'AI_TIMEOUT'});
    } finally { signal.removeEventListener('abort', cancel); }
  }
}
