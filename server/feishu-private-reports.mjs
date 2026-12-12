import { createHash } from 'node:crypto';
import { agentDeliverySchema } from './agent-delivery.mjs';
import { assertDocumentAvailable, taskDocumentDeletion } from './document-deletion-state.mjs';
import { ServiceError } from './service-error.mjs';

const recentFor = 5 * 60_000;
const maxClaims = 512;
const appFields = ['mode', 'appId', 'profile', 'ownerOpenId'];
const sameApp = (a, b) => Boolean(a && b && appFields.every(key => a[key] === b[key]));
const explicitApp = app => app?.mode === 'custom' && /^cli_[A-Za-z0-9]{5,100}$/.test(app.appId)
  && /^[A-Za-z0-9_-]{1,80}$/.test(app.profile) && /^ou_[A-Za-z0-9_-]{1,120}$/.test(app.ownerOpenId);

function validDate(date) {
  const ms = Date.parse(date);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date;
}
function readCommand(event, app, now) {
  if (event?.type !== 'im.message.receive_v1' || event.chat_type !== 'p2p' || event.sender_type !== 'user'
    || event.sender_id !== app.ownerOpenId || event.message_type !== 'text' || !/^om_[A-Za-z0-9_-]{1,120}$/.test(event.message_id)
    || !/^\d{13}$/.test(event.create_time) || (event.update_time && event.update_time !== event.create_time)) return null;
  const age = now - Number(event.create_time);
  if (age < -10_000 || age > recentFor || typeof event.content !== 'string' || event.content.length > 40) return null;
  const text = event.content.trim();
  if (text === '查日报') return { action: 'read', kind: 'daily' };
  const match = /^(查日报|重试日报|重试周报) (\d{4}-\d{2}-\d{2})$/.exec(text);
  if (!match || !validDate(match[2])) return null;
  return { action: match[1] === '查日报' ? 'read' : 'retry', kind: match[1] === '重试周报' ? 'weekly' : 'daily', date: match[2] };
}
function briefingDate(task) {
  const date = new Date(Date.parse(task.briefing.window?.end) + 8 * 3600_000);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : null;
}
function belongsTo(task, app, root) {
  return Boolean(root && task.briefing && task.cloudOnly && task.nativeSession && sameApp(task.feishuApp, app)
    && task.feishuRoot?.folderToken === root && task.runs?.length && task.runs.every(run => sameApp(run.feishuApp, app)));
}
export function assertPrivateBriefingScope(service, task) {
  const app = service.binding.applicationSnapshot();
  if (!explicitApp(app) || app.appId !== service.privateReportsAppId || !belongsTo(task, app, service.feishuSettings(app).folderToken)) {
    throw new ServiceError(409, '本次私聊重试的飞书账号、应用或根目录已变化');
  }
  assertDocumentAvailable(service, task);
}
export async function verifyPrivateBriefingScope(service, task) {
  assertPrivateBriefingScope(service, task);
  const app = task.feishuApp;
  const identity = await service.binding.requireBound(app, { allowDeferred: false });
  if (identity.verifyDeferred || identity.openId !== app.ownerOpenId || identity.appId !== app.appId) {
    throw new ServiceError(428, '无法确认本次重试的原飞书账号');
  }
  assertPrivateBriefingScope(service, task);
}
function reportLink(task) {
  const { status, target, url } = task.publication ?? {};
  if (task.status !== 'ready' || status !== 'published' || target !== 'feishu'
      || !agentDeliverySchema.safeParse({ status, url }).success) return null;
  const link = new URL(url);
  return link.origin + link.pathname;
}
function requestKey(app, id) {
  const h = createHash('sha256').update(`feishu-private-report:${app.appId}:${id}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export class FeishuPrivateReports {
  constructor(service, { now = Date.now } = {}) { this.service = service; this.now = now; }

  handle(event, application) {
    // Keep an upper bound on concurrent verification and ignore unrelated messages.
    if (this.closed || this.active || !explicitApp(application) || application.appId !== this.service.privateReportsAppId
      || !readCommand(event, application, this.now())) return;
    this.active = this.process(event, application).catch(() => {
      this.service.store.runtimeLog('feishu.private_reports.failed', { phase: 'command' }, 'warn');
    }).finally(() => { this.active = null; });
    return this.active;
  }

  async process(event, app) {
    const service = this.service;
    if (!sameApp(app, service.binding.applicationSnapshot())) return;
    const root = service.feishuSettings(app).folderToken;
    const identity = await service.binding.requireBound(app, { allowDeferred: false });
    if (this.closed || identity.verifyDeferred || identity.openId !== app.ownerOpenId || identity.appId !== app.appId
      || !sameApp(app, service.binding.applicationSnapshot()) || root !== service.feishuSettings(app).folderToken) return;
    const now = this.now(), command = readCommand(event, app, now);
    if (!command) return;
    const key = requestKey(app, event.message_id);
    if (!this.claim(key, now)) return;
    // Only use tasks recorded by this instance with an explicit owner, root and
    // same-identity run history. Imported links and legacy unscoped tasks stay local.
    const matches = root ? service.store.list().filter(task => task.briefing?.kind === command.kind && belongsTo(task, app, root)
      && !taskDocumentDeletion(service.store, task) && (!command.date || briefingDate(task) === command.date)) : [];
    const text = !root ? '工作台尚未确认飞书根目录。请在工作台设置目录后再试。'
      : command.action === 'read' ? this.list(matches) : this.retry(matches);
    if (this.closed || !sameApp(app, service.binding.applicationSnapshot()) || root !== service.feishuSettings(app).folderToken) return;
    const result = await service.binding.json(['im', '+messages-send', '--as', 'bot', '--user-id', app.ownerOpenId,
      '--text', text, '--idempotency-key', key], app);
    if (result?.ok !== true) throw new Error('private report reply not confirmed');
  }

  claim(key, now) {
    const store = this.service.store;
    const entries = (store.setting('feishu-private-report-receipts') ?? []).filter(entry => now - entry.at <= recentFor + 10_000);
    if (entries.some(entry => entry.key === key) || entries.length >= maxClaims) return false;
    // Claim before any mutation. A crash may require resending a command as a
    // new message, but replay after restart must not schedule a second retry.
    store.saveSetting('feishu-private-report-receipts', [...entries, { key, at: now }]);
    return true;
  }

  list(tasks) {
    const items = tasks.map(task => ({ date: briefingDate(task), url: reportLink(task) }))
      .filter(item => item.date && item.url).sort((a, b) => b.date.localeCompare(a.date));
    const seen = new Set();
    const unique = items.filter(item => !seen.has(item.url) && seen.add(item.url));
    return unique.slice(0, 5).map(item => `公司追踪日报 · ${item.date}\n${item.url}`).join('\n\n')
      || '未找到当前工作台、目录和飞书账号下的已发布公司日报。';
  }

  retry(tasks) {
    if (tasks.length !== 1) return '未找到唯一可重试的原任务，请到工作台核对。';
    const service = this.service, [task] = tasks;
    const original = task.terminalId && service.store.terminal(task.terminalId);
    const last = task.runs.at(-1);
    if (task.status !== 'failed' || task.publication?.status === 'published' || !task.nativeSessionId
      || original?.agent !== 'dsh-native' || original.taskId !== task.id || original.sessionId !== task.nativeSessionId
      || last?.sessionId !== original.sessionId || last.terminalId !== original.id
      || original.workspaceBindingError || original.activity !== 'waiting_input' || !service.nativeSessions?.ownsBoundSession(task.nativeSessionId)
      || service.active.has(task.id) || service.queue.some(job => job.id === task.id)
      || (task.queuedSave && (!service.queuedSaves || task.queuedSave.ownerOpenId !== task.feishuApp.ownerOpenId
        || task.queuedSave.appId !== task.feishuApp.appId))) return '原任务不可安全重试，请到工作台核对会话状态。';
    try {
      service.retry(task.id, 'research', { privateBriefing: true });
      return '已提交原报告任务重试。完成后会按原绑定发送通知。';
    } catch { return '未提交重试，请到工作台检查原任务状态。'; }
  }

  async close() { this.closed = true; await this.active; }
}
