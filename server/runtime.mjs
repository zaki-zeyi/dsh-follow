import { requireLibraryScope } from './industry.mjs';
import { networkCheck } from './retry-policy.mjs';
import { retryBusy, prepareWorkspace } from './runtime-diagnostics.mjs';
import { DocumentNotifications } from './document-notifications.mjs';
import { FeishuRecovery } from './feishu-recovery.mjs';
import { ScheduledRecovery } from './scheduled-recovery.mjs';
import { DocumentDeletions } from './document-deletions.mjs';
import { InternalReconciliation } from './internal-reconciliation.mjs';
import { TopicDeletions } from './topic-deletions.mjs';
import { TopicSchedules } from './topic-schedules.mjs';
import { TopicDigest } from './topic-digest.mjs';
import {BriefingNotifications} from './briefing-notifications.mjs';
import { InternalMaterialNotifications } from './internal-notifications.mjs';
import { WeChatBinding } from './wechat-binding.mjs';
import { WeChatNotifications } from './wechat-notifications.mjs';
import { askWeChatAgent } from './wechat-chat.mjs';
import { contextNotice } from './im-session-recovery.mjs';
import { supportsNativeIm } from './native-im-preset.mjs';
import { createWeChatNativeChat } from './wechat-native-chat.mjs';
import { imCommand } from './im-visible-reply.mjs';
import { bindWorkbenchCalls, createWorkbenchActions } from './im-workbench-actions.mjs';
import { BriefingSchedules } from './briefings.mjs';
import { resolve } from 'node:path';
import { FeishuBinding } from './feishu-binding.mjs';
import { FeishuPrivateReports } from './feishu-private-reports.mjs';
import { createFeishuNativeChat } from './feishu-native-chat.mjs';
import { askFeishuPrivateAgent } from './feishu-private-agent.mjs';
import { FeishuPrivateReportEvents } from './feishu-private-report-events.mjs';
import { FeishuDirectories } from './feishu-directories.mjs';
import { QueuedSaves } from './queued-saves.mjs';
import { QueuedSaveDocuments } from './queued-save-documents.mjs';
import { AISettings } from './ai-settings.mjs';
import { NativeSessions, NativeResearcher } from './native-sessions.mjs';
import { supportsWorkbenchModels, WorkbenchModels } from './workbench-models.mjs';
import { Store } from './store.mjs';
import { ResearchService } from './service.mjs';
import { createApp } from './app.mjs';
import { DemoResearcher } from './providers/demo.mjs';
import { HarnessResearcher } from './providers/harness.mjs';
import { CodexTerminalResearcher } from './providers/codex-terminal.mjs';
import { TerminalManager, attachTerminalWebSocket } from './terminal.mjs';
import { DemoPublisher } from './providers/publisher.mjs';
import { startTelemetry } from './telemetry.mjs';
import { AgentPublisher } from './agent-delivery.mjs';
import { createServer } from 'node:http';
import { realpathSync, mkdirSync, openSync, closeSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { observeProcessExit, recordTrace, recordRuntimeStart, recordRuntimePhase, recordRuntimeStop } from './connection-trace.mjs';
import { fileURLToPath } from 'node:url';
import { RESEARCH_TIMEOUT_MS } from './product.mjs';
const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
// The DSH context rejects reads of undeclared services, even via optional chaining.
function hostVersion(env) {
  if (env.DSH_VERSION) return env.DSH_VERSION;
  for (const entry of [env.DSH_CLI_PATH, process.argv[1]]) {
    if (!entry) continue;
    let path;
    try { path=realpathSync(entry); } catch { continue; }
    for (const relative of ['../../package.json','../package.json','../../../package.json']) {
      try {
        const manifest=JSON.parse(readFileSync(resolve(path,relative),'utf8'));
        if (manifest.name==='@deepseek-ai/dsh') return manifest.version;
      } catch { /* Some embedded launchers do not expose the CLI package. */ }
    }
  }
  return 'unknown';
}
export function dataIdentity(path) { return createHash('sha256').update(resolve(path)).digest('hex'); }
export async function startRuntime({ env = process.env, port = Number(env.PORT ?? 3088), dataDir = resolve(env.DATA_DIR ?? './data'), dist = fileURLToPath(new URL('../dist', import.meta.url)), host, binding, directories, libraryRun, libraryImportRun, analysisRun, publicationRun, queuedDocuments, workbenchModelsSupported, wechatApi, launch } = {}) {
  const startup={step:'lock',started:Date.now(),retries:0,source:launch?.source};
  dataDir = resolve(dataDir);
  await retryBusy(()=>mkdirSync(dataDir, { recursive: true }),startup);
  const lock = resolve(dataDir, '.runtime.lock');
  let fd;
  try { fd = await retryBusy(()=>openSync(lock, 'wx'),startup); } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const pid = Number(readFileSync(lock, 'utf8'));
    try { process.kill(pid, 0); } catch (e) { if (e.code === 'ESRCH') { unlinkSync(lock); fd = openSync(lock, 'wx'); } else throw e; }
    if (fd === undefined) throw new Error('调研数据库已由其他服务使用，请连接原服务');
  }
  try {
    try { writeFileSync(fd, String(process.pid)); } finally { closeSync(fd); }
  } catch (error) {
    try { unlinkSync(lock); } catch {}
    throw error;
  }
  const server = createServer();
  let store, terminals, service, terminalSockets, nativeSessions, workbenchModels, privateReports, privateReportEvents, feishuChat, wechatChat;
  let imActions, heartbeat, removeExitObservers;
  function beginShutdown(source='runtime') {
    clearInterval(heartbeat);
    recordRuntimePhase(store,'closing',service,source);
  }
  const stopPrivateChats = async () => {
    await Promise.allSettled([privateReports?.close(), privateReportEvents?.close(), service?.wechatBinding?.close()]);
    await Promise.allSettled([feishuChat?.close(), wechatChat?.close()]);
  };
  const release = () => { try { unlinkSync(lock); } catch {} };
  try {
    const mode = env.RESEARCH_MODE ?? 'codex';
    if (!['demo', 'live', 'codex', 'native'].includes(mode)) throw new Error('RESEARCH_MODE 只能是 demo、live、codex 或 native');
    startup.step='database';
    store = await retryBusy(()=>new Store(resolve(dataDir, 'research.sqlite')),startup);
    if (!binding) store.telemetry = startTelemetry(store,version,env,{deferred:true,dshVersion:hostVersion(env)});
    try {
      store.telemetry?.previousSession(store.setting('monitor-runtime-state'));
    } catch { /* Optional diagnostics. */ }
    recordRuntimeStart(store);
    if (store.telemetry) removeExitObservers=observeProcessExit(store,()=>service);
    startup.step='listen';
    await new Promise((done, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', done); });
    startup.step='settings';
    const aiSettings = new AISettings(dataDir);
    terminals = new TerminalManager(store, { aiSettings, dshCommand: env.DSH_COMMAND, command: env.CODEX_COMMAND, workRoot: env.CODEX_WORK_ROOT ?? resolve(dataDir, 'codex'), model: env.CODEX_MODEL });
    startup.step='host_session';
    if (mode === 'native') { if (!host?.sessionController || !host?.permissionPresets) throw new Error('原生会话模式需要在宿主 DSH 插件中运行'); nativeSessions = new NativeSessions(store, host, { workRoot: resolve(dataDir, 'sessions'), paused: true }); }
    const researcher = mode === 'native' ? new NativeResearcher(nativeSessions, { legacy: new CodexTerminalResearcher(terminals) })
      : mode === 'codex' ? new CodexTerminalResearcher(terminals, { timeoutMs: Number(env.CODEX_TIMEOUT_MS ?? RESEARCH_TIMEOUT_MS) })
      : mode === 'demo' ? new DemoResearcher()
      : new HarnessResearcher({ command: env.HARNESS_COMMAND, args: env.HARNESS_ARGS ? JSON.parse(env.HARNESS_ARGS) : undefined,
        home: env.HARNESS_HOME, provider: env.HARNESS_PROVIDER, model: env.HARNESS_MODEL, timeoutMs: Number(env.HARNESS_TIMEOUT_MS ?? RESEARCH_TIMEOUT_MS) });
    const publisher = mode === 'demo' ? new DemoPublisher(store) : new AgentPublisher(store, terminals);
    startup.step='service';
    service = new ResearchService(store, researcher, publisher, { mode });
    service.cloudOnly = mode === 'native';
    service.binding = binding ?? new FeishuBinding({ command: env.LARK_CLI_COMMAND, store, privateChat: Boolean(nativeSessions) });
    if (nativeSessions && !binding) service.binding.restoreCLI();
    terminals.config.larkCommand = service.binding.command;
    if (nativeSessions) nativeSessions.larkCommand = service.binding.command;
    // Keep read-only verification and recovery for previously accepted drafts.
    // New DSH tasks are written directly by the user's Agent.
    service.directories = directories ?? (service.cloudOnly && !binding ? new FeishuDirectories(store, { command: service.binding.command, binding:service.binding }) : undefined);
    if (nativeSessions && service.directories?.list) {
      nativeSessions.guardStorage = true;
      requireLibraryScope(store, service.directories, libraryImportRun ?? libraryRun);
    }
    if (nativeSessions && service.directories && (queuedDocuments || !binding)) {
      const documents = queuedDocuments ?? new QueuedSaveDocuments(service.binding.command);
      service.queuedSaves = new QueuedSaves(service, documents);
      service.topicDigest = new TopicDigest(service, documents);
      nativeSessions.queuedSaving = true;
    }
    terminals.onDelivery = (id, terminalId, receipt) => service.recordAgentDelivery(id, terminalId, receipt);
    terminals.onSessionExit = (id, terminalId) => service.agentTerminalExited(id, terminalId);
    service.terminals = terminals; service.aiSettings = aiSettings; service.nativeSessions = nativeSessions;
    if (nativeSessions) {
      nativeSessions.isTaskActive = id => service.active.has(id);
      nativeSessions.onDelivery = (id, binding, receipt) => service.recordAgentDelivery(id, binding, receipt);
      nativeSessions.onActivity = id => {
        if (!service.active.has(id)) service.cloudWrites.release(id);
        const task = store.get(id);
        if (task) service.event(id, 'session-state', { sessionId: task.nativeSessionId });
      };
    }
    service.briefingSchedules = new BriefingSchedules(service, host, `http://127.0.0.1:${server.address().port}`);
    service.topicSchedules = new TopicSchedules(service,host,{publicationRun});
    service.topicDeletions = new TopicDeletions(service,{publicationRun});
    service.notifications = new BriefingNotifications(service);
    if (nativeSessions) service.documentNotifications = new DocumentNotifications(service);
    service.internalNotifications = new InternalMaterialNotifications(service);
    service.internalReconciliation = new InternalReconciliation(service);
    service.documentDeletions = new DocumentDeletions(service,{publicationRun});
    if (nativeSessions) {
      const workbenchUrl = `http://127.0.0.1:${server.address().port}`;
      imActions = createWorkbenchActions(service, workbenchUrl);
      // Reconcile existing host sessions before observing events or receipts.
      startup.step='workspace';
      await prepareWorkspace(nativeSessions,startup);
      if (supportsNativeIm(host)) {
        startup.step='feishu_chat';
        feishuChat = await createFeishuNativeChat(host, service, workbenchUrl, startup.feishuChat={});
        startup.step='wechat_chat';
        wechatChat = await createWeChatNativeChat(host, service, workbenchUrl, startup.wechatChat={});
      }
      startup.step='model_catalog';
      const enabled = workbenchModelsSupported ?? await supportsWorkbenchModels(host);
      workbenchModels = new WorkbenchModels(store, host, id =>
        nativeSessions.ownsBoundSession(id) || feishuChat?.ownsSession(id) || wechatChat?.ownsSession(id), enabled);
      service.workbenchModels = workbenchModels;
      // Loading a saved binding starts polling immediately, so install the
      // workspace and admission guards before accepting a WeChat message.
      const askWeChat = wechatChat?.ask ?? ((text, options) => askWeChatAgent(host, text, { ...options, route: workbenchModels.selectedRoute() }));
      startup.step='wechat_binding';
      service.wechatBinding = new WeChatBinding(dataDir, { api: wechatApi, replyRecovery:wechatChat?.replyRecovery, binding: service.store.telemetry?.binding,
        record: details => {
          store.runtimeLog('wechat.chat.connection', details);
          store.telemetry?.connection?.(details,service.wechatNotifications?.pendingSummary()?.pending);
        },
        diagnose: (name,error,operation,delayMs,cycleMs)=>store.telemetry?.channel?.(name,{operation,delayMs,cycleMs},error), async askAgent(text, options) {
        if (wechatChat?.degraded) return '微信会话暂不可用，请重启工作台后重试。';
        store.telemetry?.active('wechat','wechat');
        const { signal, generation, messageId } = options, isCurrent = imActions.capture(options.isCurrent);
        const date = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
        const context = { signal, isCurrent, input: text, channel: 'wechat', channelId: generation, messageKey: `wechat:${generation}:${messageId}` };
        const confirmed = await imActions.confirm(context);
        if (confirmed !== undefined) return confirmed;
        const calls = bindWorkbenchCalls(imActions, context);
        let output;
        try { output = await askWeChat(text, { ...options, date, isCurrent, resolveCommand: calls.resolveCommand }); }
        catch(error) {
          const limited=error?.turnFailure==='RATE_LIMIT';
          const pause=limited && workbenchModels.guard.state().pause;
          const cooldownMs=pause?.reason==='rate_limit' ? Math.max(0,pause.retryAt-Date.now()) : undefined;
          if (!signal.aborted) store.telemetry?.failure('wechat.agent',{cooldownMs},error,store.telemetry.begin('wechat'));
          if (!signal.aborted && isCurrent()) {
            const notice=limited ? (cooldownMs ? '当前模型触发限流，请约 '+Math.ceil(cooldownMs/60000)+' 分钟后再试。' :
              '当前模型触发限流，请稍后再试。') : contextNotice('wechat', error);
            const reply = [notice, calls.interruptedReply].filter(Boolean).join('\n');
            if (reply) return reply;
          }
          throw error;
        }
        if (wechatChat) return calls.confirmation ?? output;
        const command = imCommand(output);
        if (command === undefined) return output;
        return (command && await imActions.reply(command, context)) || '未能识别工作台操作，请重新描述。';
      } });
      startup.step='pin_sessions';
      await Promise.all([feishuChat?.pinCurrent(), wechatChat?.pinCurrent()]);
      service.wechatNotifications = new WeChatNotifications(service, service.wechatBinding);
      nativeSessions.paused = false;
    }
    if (nativeSessions) service.offline = networkCheck();
    if (nativeSessions) service.scheduledRecovery = new ScheduledRecovery(service);
    if (workbenchModels) workbenchModels.guard.onChange = () => queueMicrotask(() => service.drain());
    if (workbenchModels) workbenchModels.onRouteChanged = reason => {
      service.drain();
      try { void service.scheduledRecovery?.modelChanged(reason); }
      catch { store.runtimeLog('schedule.recovery.deferred', {}, 'warn'); }
    };
    service.feishuRecovery = new FeishuRecovery(service);
    startup.step='recovery';
    service.recover();
    startup.step='schedules';
    service.feishuRecovery.start();
    service.wechatNotifications?.start();
    service.cloudWrites.start();
    service.queuedSaves?.start();
    service.topicSchedules.start();
    service.topicDigest?.start();
    if (service.scheduledRecovery) service.scheduledRecovery.start();
    else void service.briefingSchedules.catchUpMissed().catch(() => {});
    recordTrace(store,'runtime.started',{status:'ready',phase:service.mode});

    startup.step='routes';
    server.on('request', createApp(service, { dist, libraryRun, libraryImportRun, analysisRun, publicationRun, health: { application: 'industry-research', version, dataIdentity: dataIdentity(dataDir), transport: researcher.transport ?? 'json' } }));
    terminalSockets = attachTerminalWebSocket(server, terminals);
    if (feishuChat?.degraded) {
      service.feishuConnection=()=>({state:'degraded'});
    } else if (nativeSessions) {
      startup.step='listener';
      privateReports = new FeishuPrivateReports(service, {
        askAgent: feishuChat?.ask ?? ((text, date, options) => askFeishuPrivateAgent(host, text, date, { ...options, route: workbenchModels.selectedRoute() })),
        workbench: imActions, native: Boolean(feishuChat),
      });
      privateReportEvents = new FeishuPrivateReportEvents(service.binding,
        (event, app) => privateReports.handle(event, app), {
          record: details => store.runtimeLog('feishu.chat.connection', details),
          onStatus: (status,operation,diagnostic) => {
            store.runtimeLog('feishu.private_reports.listener', { status,operation,...diagnostic }, status === 'connection_failed' ? 'warn' : 'info');
            if (status === 'ready') service.binding.onNotificationReady?.();
          },
        });
      service.feishuConnection = () => privateReportEvents.connection();
      privateReportEvents.start();
    }
    if (store.telemetry) {
      const beat=()=>{
        recordRuntimePhase(store,'ready',service);
        try { service.briefingSchedules?.observeDaily(); } catch { /* Optional schedule coverage. */ }
      };
      beat();
      heartbeat=setInterval(beat,60000).unref();
      startup.step='ready';
      service.startupDiagnosticId=store.telemetry.startup(startup)?.incident;
      store.telemetry.loaded();
    }
  } catch (error) {
    const failed=store?.telemetry?.startup(startup,error);
    if (launch) {
      launch.step=startup.step;
      launch.incident=failed?.incident;
    }
    const delivery=store?.telemetry?.flushStartup?.(failed?.uuid)?.catch(()=>{});
    clearInterval(heartbeat);
    removeExitObservers?.();
    if (store) recordRuntimeStop(store,'startup_failed');
    recordTrace(store,'runtime.start_failed',{status:'failed'},'error');
    // Release the lock even if an incomplete host service fails to dispose.
    server.close();
    server.closeAllConnections();
    for (const dispose of [stopPrivateChats,()=>workbenchModels?.close(),()=>service?.close(),
      ()=>service?.binding?.close(),()=>terminals?.close(),()=>nativeSessions?.close(),()=>delivery,()=>store?.close()]) {
      try { await dispose(); } catch { /* Preserve the original startup error. */ }
    }
    release();
    throw error;
  }
  let closing;
  return { server, service, dataDir, beginShutdown, url: `http://127.0.0.1:${server.address().port}`, close(source) {
    return closing ??= (async () => {
      beginShutdown(source);
      terminalSockets.close(); const stopped = new Promise((done, reject) => server.close(error => error ? reject(error) : done())); server.closeAllConnections(); await stopPrivateChats(); await stopped; workbenchModels?.close(); await service.close(); service.binding?.close(); await terminals.close(); nativeSessions?.close(); removeExitObservers?.(); recordRuntimeStop(store); store.close(); release(); })();
  } };
}
