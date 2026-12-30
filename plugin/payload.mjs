import { englishTitle, optionLabel } from '../server/report-language.mjs';
import { createRepairAgent } from '../server/repair-agent.mjs';
import { ServiceError } from '../server/service-error.mjs';
import { canContinue, isNativeRetry } from '../server/native-progress.mjs';
import { modelIssue } from '../server/native-model-failure.mjs';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { startRuntime, dataIdentity } from '../server/runtime.mjs';
import { PRODUCT_NAME } from '../server/product.mjs';
export const name = 'dsh-industry-research';
const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
// Retain the existing storage namespace and health protocol for upgrades.
export const inject = ['webServer', 'connection', 'sessionController', 'permissionPresets', 'workspaceRegistry', 'agents', 'agentDefaultModel', 'sessionTitle', 'sessionPersistence', 'agentPresets'];
export async function connectRuntime(config = {}, host, launch) {
  const dataDir = resolve(config.dataDir ?? resolve(process.env.DSH_HOME ?? resolve(homedir(), '.dsh'), 'industry-research'));
  const port = config.port ?? 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('调研服务端口无效');
  if (port) {
    let health;
    try { const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1500) }); health = await response.json(); } catch {}
    if (health) {
      if (health.application !== 'industry-research' || health.dataIdentity !== dataIdentity(dataDir)) throw new Error(`端口 ${port} 已被其他服务或其他调研数据库占用`);
      if (health.version !== version) throw new Error(`端口 ${port} 正在运行${PRODUCT_NAME} ${health.version ?? '未知版本'}，请先停止旧服务`);
      if (host && config.mode !== 'demo' && health.transport !== 'dsh-native') throw new Error('已有调研服务不支持宿主原生会话，请停止旧服务后重新启用插件');
      return { url: `http://127.0.0.1:${port}`, dataDir, owned: false, close: async () => {} };
    }
  }
  const env = { ...process.env, RESEARCH_MODE: host && config.mode !== 'demo' ? 'native' : config.mode ?? 'codex', CODEX_MODEL: config.model ?? process.env.CODEX_MODEL, CODEX_COMMAND: config.command ?? process.env.CODEX_COMMAND };
  const runtime = await startRuntime({ env, port, dataDir, host, launch });
  return { ...runtime, owned: true };
}
// Project the in-progress turn only. The save handler owns the durable run.
export function sessionProgress(task, meta) {
  const retrying = !task.queuedSave && task.nativeSessionId === meta?.sessionId && isNativeRetry(task, meta);
  return { retrying, status: retrying ? 'running' : task.status, runCount: task.runs.length + Number(retrying) };
}

export function apply(ctx, config = {}) {
  let stopped = false, runtime, repair;
  let status = { state: 'starting', version };
  // A failed workbench is a panel state. Do not reject DSH's plugin tree.
  // The runtime still rolls back its own hooks, lock and HTTP server on failure.
  async function start(source) {
    const launch={source};
    status={state:'starting',version};
    try {
      const result=await connectRuntime(config,ctx,launch);
      if (stopped) { await result.close(); return; }
      runtime=result;
      if (runtime.service?.nativeSessions) repair=createRepairAgent(ctx,runtime.service,version);
      status={state:'ready',url:result.url,owned:result.owned,version};
    } catch {
      if (runtime) {
        try { await runtime.close(); } catch { /* The host must remain usable. */ }
        runtime=undefined;
      }
      status={state:'error',version,isolated:true,incident:launch.incident,
        workspace:launch.step==='workspace',
        message:launch.step==='workspace'?'工作区接入失败，请稍后重新连接工作台。':'工作台启动失败，请查看插件日志并重新连接。'};
    }
  }
  let ready;
  function registerAuthenticatedRoute(path, handler) {
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path, auth: 'required', handler(req, res, peer) {
      res.setHeader('Cache-Control', 'no-store');
      // Newer DSH web servers authenticate the request before calling the handler.
      if (peer) return handler(req, res);
      // Older DSH web servers leave authentication to the route.
      const admission = ctx.connection.admit(req);
      if ('rejection' in admission) {
        res.statusCode = admission.rejection;
        res.end();
        return;
      }
      return handler(req, res);
    } }));
  }
  registerAuthenticatedRoute('/industry-research/status', (req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (req.method==='POST') {
      if (stopped || req.headers?.['x-workbench-restart']!=='1') {
        res.statusCode=403;
        return res.end();
      }
      // Synchronously switches to "starting", coalescing concurrent clicks.
      if (status.state==='error') ready=start('panel_retry');
    }
    res.end(JSON.stringify(status));
  });
  registerAuthenticatedRoute('/industry-research/theme.css', (_req, res) => {
    res.setHeader('Content-Type', 'text/css; charset=utf-8');
    res.end(readFileSync(new URL('./workbench-theme.css', import.meta.url), 'utf8'));
  });
  function sessionBinding(id) {
    const task = runtime?.service?.require(id);
    if (!task?.nativeSession || !task.nativeSessionId) throw new Error('该任务没有宿主原生会话');
    const store = runtime.service.store;
    const meta = canContinue(task) && task.terminalId ? store.terminal(task.terminalId) : null;
    const progress = sessionProgress(task, meta);
    const issue = progress.status === 'failed' && meta && modelIssue(store, task, meta);
    const modelError = issue && task.error === issue.message ? issue.message : undefined;
    return { taskId: id, modelError, sessionId: task.nativeSessionId, direction: task.direction,
      englishDirection: englishTitle(task),
      englishSources: task.analysis ? 'Company profiles' : task.internal ? (task.internal.sourceType === 'local' ? 'Local file' : 'Online source')
        : (task.industry ?? task.briefing ?? task.topic)?.sources?.map(optionLabel).join(', '),
      cloudOnly: Boolean(runtime.service.cloudOnly), publicationUrl: task.publication.target === 'feishu' && task.publication.status === 'published' ? task.publication.url : null, reportReady: Boolean(task.report), publicationStatus: task.publication.status, ...progress, createdAt: task.createdAt, sources: task.sources };
  }
  registerAuthenticatedRoute('/industry-research/session', (req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    try {
      const id = new URL(req.url, 'http://localhost').searchParams.get('taskId');
      if (!/^[a-f0-9-]{36}$/.test(id ?? '')) throw new Error('任务标识无效');
      res.end(JSON.stringify(sessionBinding(id)));
    } catch { res.statusCode = 409; res.end(JSON.stringify({ error: `无法打开任务的宿主原生会话，请在${PRODUCT_NAME}检查状态` })); }
  });
  if (config.mode !== 'demo') registerAuthenticatedRoute('/industry-research/repair', async (req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    try {
      if (req.method !== 'POST' || req.headers['x-workbench-repair'] !== '1' ||
        req.headers['content-type'] !== 'application/json') throw new ServiceError(400,'修复请求无效');
      if (!repair || stopped) throw new ServiceError(503,'请等待 DSH 工作台启动完成后重试。');
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 8192) throw new ServiceError(413,'错误信息过长');
        chunks.push(chunk);
      }
      const binding = await repair.ask(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      if (binding.taskId) {
        const detail = sessionBinding(binding.taskId);
        if (detail.sessionId !== binding.sessionId) throw new ServiceError(409,'任务会话已变化，请核对原会话。');
        res.end(JSON.stringify(detail));
      } else res.end(JSON.stringify(binding));
    } catch (error) {
      res.statusCode = error instanceof ServiceError ? error.status : 400;
      res.end(JSON.stringify({error:error instanceof ServiceError ? error.message : '无法发起修复，请检查 DSH 原生会话和工作区。'}));
    }
  });
  ctx.effect(() => async () => { stopped = true; runtime?.beginShutdown?.('host_dispose'); await ready.catch(() => {}); await repair?.close(); await runtime?.close(); });
  ready=start('plugin');
  return ready;
}
