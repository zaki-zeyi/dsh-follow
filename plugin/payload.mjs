import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { startRuntime, dataIdentity } from '../server/runtime.mjs';
import { PRODUCT_NAME } from '../server/product.mjs';
export const name = 'dsh-industry-research';
const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
// Retain the existing storage namespace and health protocol for upgrades.
export const inject = ['webServer', 'sessionController', 'permissionPresets', 'workspaceRegistry'];
export async function connectRuntime(config = {}, host) {
  const dataDir = resolve(config.dataDir ?? resolve(process.env.DSH_HOME ?? resolve(homedir(), '.dsh'), 'industry-research'));
  const port = config.port ?? 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('调研服务端口无效');
  const mode = host && config.mode !== 'demo' ? 'native' : config.mode ?? 'codex';
  if (config.feishuTransport !== undefined && !['openapi', 'cli'].includes(config.feishuTransport)) throw new Error('飞书传输模式无效');
  const feishuTransport = config.feishuTransport ?? (mode === 'native' ? 'openapi' : 'cli');
  if (feishuTransport === 'openapi' && mode !== 'native') throw new Error('飞书 API 直连需要原生工作台');
  if (port) {
    let health;
    try { const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1500) }); health = await response.json(); } catch {}
    if (health) {
      if (health.application !== 'industry-research' || health.dataIdentity !== dataIdentity(dataDir)) throw new Error(`端口 ${port} 已被其他服务或其他调研数据库占用`);
      if (health.version !== version) throw new Error(`端口 ${port} 正在运行${PRODUCT_NAME} ${health.version ?? '未知版本'}，请先停止旧服务`);
      if ((health.feishuTransport ?? 'cli') !== feishuTransport) throw new Error('已有服务使用其他飞书连接方式，请先停止旧服务');
      if (host && config.mode !== 'demo' && health.transport !== 'dsh-native') throw new Error('已有调研服务不支持宿主原生会话，请停止旧服务后重新启用插件');
      return { url: `http://127.0.0.1:${port}`, dataDir, owned: false, close: async () => {} };
    }
  }
  const env = { ...process.env, RESEARCH_MODE: mode, CODEX_MODEL: config.model ?? process.env.CODEX_MODEL, CODEX_COMMAND: config.command ?? process.env.CODEX_COMMAND };
  const runtime = await startRuntime({ env, port, dataDir, host, ...(feishuTransport === 'openapi' ? { openApiFeishu: {} } : {}) });
  return { ...runtime, owned: true };
}
export function apply(ctx, config = {}) {
  let stopped = false, runtime;
  let status = { state: 'starting', version };
  const ready = connectRuntime(config, ctx).then(async result => {
    if (stopped) return result.close();
    runtime = result;
    status = { state: 'ready', url: result.url, owned: result.owned, version };
  }).catch(error => {
    status = { state: 'error', message: error.message, version };
    throw error;
  });
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/industry-research/status', handler(_req, res) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify(status));
  } }));
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/industry-research/theme.css', handler(_req, res) { res.setHeader('Content-Type', 'text/css; charset=utf-8'); res.setHeader('Cache-Control', 'no-store'); res.end(readFileSync(new URL('./workbench-theme.css', import.meta.url), 'utf8')); } }));
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/industry-research/session', handler(req, res) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.setHeader('Cache-Control', 'no-store');
    try {
      const id = new URL(req.url, 'http://localhost').searchParams.get('taskId');
      if (!/^[a-f0-9-]{36}$/.test(id ?? '')) throw new Error('任务标识无效');
      const task = runtime?.service?.require(id);
      if (!task?.nativeSession || !task.nativeSessionId) throw new Error('该任务没有宿主原生会话');
      res.end(JSON.stringify({ taskId: id, sessionId: task.nativeSessionId, direction: task.direction, cloudOnly: Boolean(task.cloudOnly), publicationUrl: task.publication.target === 'feishu' && task.publication.status === 'published' ? task.publication.url : null, reportReady: Boolean(task.report), publicationStatus: task.publication.status, status: task.status, createdAt: task.createdAt, sources: task.sources, runCount: task.runs.length }));
    } catch { res.statusCode = 409; res.end(JSON.stringify({ error: `无法打开任务的宿主原生会话，请在${PRODUCT_NAME}检查状态` })); }
  } }));
  ctx.effect(() => async () => { stopped = true; await ready.catch(() => {}); await runtime?.close(); });
  return ready;
}
