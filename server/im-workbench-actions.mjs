import { businessTools, createBusinessActions } from './im-business.mjs';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { agentDeliverySchema } from './agent-delivery.mjs';
import { documentScope } from './document-deletion-state.mjs';
import { industryInputSchema, preferences } from './industry.mjs';
import { DEFAULT_RESEARCH_SOURCE } from './industry-defaults.mjs';
import { topicInput, topicScope } from './topics.mjs';
import { topicScheduleInput } from './topic-schedules.mjs';
import { ServiceError } from './service-error.mjs';

const wrongScope = '工作台或聊天绑定已变化，请重新发送这条指令。';
const invalidAction = '没能确认要执行的工作台操作，请补充具体的报告、专题、公司或时间。';
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const title = z.string().trim().min(1).max(200);
const industry = industryInputSchema.omit({ prompt: true, requirements: true }).partial()
  .extend({ requirements: z.string().trim().max(2000).optional() });
const reportKinds = z.enum(['all', 'daily_all', 'daily', 'weekly', 'topic_daily', 'topic_total', 'digest']);
const reportLabels = { daily: '公司日报', weekly: '公司周报', topic_daily: '专题日报', topic_total: '主题初始总报', digest: '汇总日报' };
const statusLabels = { queued: '排队中', running: '进行中', ready: '已完成', failed: '失败', interrupted: '已中断', cancelled: '已取消' };

const operations = {
  ...Object.fromEntries(Object.entries(businessTools).map(([op, tool]) => [op, tool.schema])),
  list_reports: z.object({ kind: reportKinds.default('all'), date: z.iso.date().optional() }).strict(),
  start_company_research: industry.required({ companies: true }),
  start_topic_tracking: topicInput.omit({ prompt: true, topicId: true }).partial({ sources: true }),
  set_company_schedule: industry.extend({
    kind: z.enum(['daily', 'weekly']), time: clock.optional(), weekday: z.number().int().min(1).max(7).optional(),
    enabled: z.boolean().default(true),
  }).strict(),
  set_topic_daily: z.object({
    topic: title, time: clock.optional(), enabled: z.boolean().default(true),
    range: topicScheduleInput.shape.range, sources: industry.shape.sources, requirements: industry.shape.requirements,
  }).strict(),
};
export const workbenchOperations = Object.keys(operations);
const envelope = z.object({ action: z.literal('workbench'), operation: z.enum(workbenchOperations), args: z.unknown() }).strict();

export function workbenchActionPrompt(date) {
  return `北京时间今天是 ${date}。workbench 的 operation 是操作名，args 是参数对象。sources、companies、dimensions 提交的是完整数组。计划时间使用北京时间。
- list_reports 查询工作台报告，返回最近五份。args.kind 可为 all（全部报告）、daily_all（公司日报、专题日报和汇总日报）、daily（公司日报）、weekly（公司周报）、topic_daily（专题日报）、topic_total（主题初始总报）、digest（汇总日报）。可选 args.date（北京时间 YYYY-MM-DD）。
- start_company_research 启动公司追踪。args.companies 为公司名数组。dimensions、sources 为可选数组，requirements 为可选文字。默认使用工作台维度和全网信源，关联公司日报及周报计划。
- start_topic_tracking 启动专题追踪。args.question 为调研方向，sources 和 requirements 可选，新专题默认开启日报。
- set_company_schedule 设置或关闭公司日报、周报。args.kind 为 daily 或 weekly，time 为北京时间 HH:mm，weekday 为周一 1 至周日 7。companies、dimensions、sources、requirements 可选，省略则沿用原计划。关闭时设置 enabled:false，传 companies 时仅停止这些公司。新建计划需提供公司。
- set_topic_daily 设置或关闭专题的日报。args.topic 为专题全名，time 为北京时间 HH:mm，关闭时设置 enabled:false。可选 sources 数组、requirements 文字、range={startDaysAgo:非负整数,startTime:"HH:mm",endDaysAgo:非负整数,endTime:"HH:mm"}，省略沿用原计划。
${Object.entries(businessTools).map(([op, tool]) => `- ${op} ${tool.help}`).join('\n')}`;
}

function beijingDate(value) {
  const instant = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(instant) ? new Date(instant + 8 * 3_600_000).toISOString().slice(0, 10) : '';
}

function documentLink(url) {
  if (!agentDeliverySchema.safeParse({ status: 'published', url }).success) return undefined;
  const link = new URL(url);
  return link.origin + link.pathname;
}

function reportCard(task, kind, date) {
  const title = task.direction || reportLabels[kind];
  const link = task.publication?.status === 'published' ? documentLink(task.publication.url) : undefined;
  const status = link ? '已发布' : statusLabels[task.status] ?? '待发布';
  return { title, date, link, status };
}

function taskReply(task) {
  if (task.remoteOnly && task.publication?.url) return [task.direction,'已复用飞书中的日报',task.publication.url].join('\n');
  const tracking = [
    task.autoBriefings?.daily === 'enabled' && '已启用公司日报',
    task.autoBriefings?.weekly === 'enabled' && '已启用公司周报',
    task.autoDaily?.status === 'pending' && '专题日报计划设置中。',
    task.autoDaily?.status === 'enabled' && `已启用专题日报（${task.autoDaily.time}）`,
  ].filter(Boolean);
  const status = statusLabels[task.status] ?? '已提交';
  return [`${task.direction} · ${status}`, `任务 ID：${task.id}`,
    task.nativeSessionId && '可在 DSH「工作区 → dsh-follow」打开任务会话。',
    ...tracking].filter(Boolean).join('\n');
}

function scheduleReply(name, plan) {
  if (!plan.enabled) return `已关闭${name}。`;
  const weekday = plan.kind === 'weekly' ? `每周${'一二三四五六日'[plan.weekday - 1]}` : '每天';
  const next = plan.nextRunAt ? new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23',
  }).format(new Date(plan.nextRunAt)) : null;
  return `已保存${name}计划，${weekday} ${plan.time}（北京时间）。${next ? `\n下次运行：${next}` : ''}`;
}

// Each tool call has its own idempotency key. Keep the owner's confirmation
// out of the agent history, even if the next model step is interrupted.
export function bindWorkbenchCalls(workbench, context, report) {
  let started = false, confirmation, lastResult;
  const onConfirmation = text => { confirmation = text; };
  return {
    get started() { return started; },
    get confirmation() { return confirmation; },
    get interruptedReply() {
      return confirmation ?? (lastResult && `本轮会话中断，最后一次操作返回了以下结果。\n${lastResult}`);
    },
    async resolveCommand(command, turnSignal, callId) {
      const signal = AbortSignal.any([context.signal, turnSignal]);
      if (!context.isCurrent() || signal.aborted) return;
      started = true;
      const messageKey = JSON.stringify([context.messageKey, callId]);
      let result = await workbench?.reply(command, { ...context, signal, messageKey, onConfirmation });
      if (!context.isCurrent() || signal.aborted) return;
      if (result === undefined && report) result = await report(command, onConfirmation);
      lastResult = result;
      return result;
    },
  };
}

export function createWorkbenchActions(service, url) {
  const scope = () => {
    const app = service.binding.applicationSnapshot?.();
    return documentScope(service.feishuSettings(app), app);
  };
  const askPath = async (context, path, { method = 'GET', data, start, key } = {}) => {
    context.assertCurrent();
    const headers = {};
    if (data !== undefined) headers['Content-Type'] = 'application/json';
    if (start) headers[start] = 'true';
    if (start==='X-Start-Topic-Daily') headers.Prefer = 'respond-async';
    if (key) headers['Idempotency-Key'] = key;
    const response = await fetch(new URL(path, url), {
      method, headers, redirect: 'error', body: data === undefined ? undefined : JSON.stringify(data),
      signal: AbortSignal.any([context.signal, AbortSignal.timeout(45_000)]),
    });
    const result = await response.json();
    context.assertCurrent();
    if (!response.ok) throw new ServiceError(response.status, result?.error || '工作台暂时无法完成该操作。');
    return result;
  };

  async function reports(args, context) {
    const kind = args.kind, reports = [];
    if (['all', 'daily_all', 'daily', 'weekly'].includes(kind)) {
      const filter = kind === 'daily_all' ? 'daily' : kind;
      const data = await askPath(context, '/api/briefings' + (filter === 'all' ? '' : '?kind=' + filter));
      const currentScope = scope();
      for (const task of data.items) {
        const saved = service.store.get(task.id);
        if (saved && (!saved.feishuRoot || documentScope(saved.feishuRoot, saved.feishuApp) !== currentScope)) continue;
        const titleDate = task.direction?.match(/(\d{4})[.年-](\d{2})[.月-](\d{2})/)?.slice(1).join('-');
        const date = beijingDate(task.briefing?.window?.end) || titleDate || beijingDate(task.createdAt);
        reports.push(reportCard(task, task.briefing?.kind, date));
      }
    }
    if (['all', 'daily_all', 'topic_daily', 'topic_total', 'digest'].includes(kind)) {
      const data = await askPath(context, '/api/topics');
      for (const group of data.items.filter(item => !item.deletion)) {
        if (['all', 'daily_all', 'topic_daily'].includes(kind)) {
          for (const task of group.dailyReports) {
            const window = task.topic.window;
            reports.push(reportCard(task, 'topic_daily', window.reportDate || beijingDate(window.end) || beijingDate(task.createdAt)));
          }
        }
        if ((kind === 'all' || kind === 'topic_total') && group.totalReport) {
          const task = group.totalReport;
          reports.push(reportCard(task, 'topic_total', beijingDate(task.createdAt)));
        }
      }
      if (['all', 'daily_all', 'digest'].includes(kind)) {
        const digest = data.digest;
        if (digest?.url) reports.push({ title: '汇总日报', date: digest.date, link: documentLink(digest.url), status: '已发布' });
        if (kind === 'digest' && args.date && args.date !== digest?.date) {
          const app = service.binding.applicationSnapshot?.();
          const currentTopicScope = topicScope(service.feishuSettings(app), app);
          const history = await askPath(context, '/api/topics/digest/history?scope=' + encodeURIComponent(currentTopicScope));
          const match = history.items.find(item => item.date === args.date);
          if (match) reports.push({ title: '汇总日报', date: match.date, link: documentLink(match.url), status: '已发布' });
        }
      }
    }
    const unique = new Map();
    for (const item of reports.filter(item => !args.date || item.date === args.date)) {
      const key = item.link ?? JSON.stringify(item);
      if (!unique.has(key)) unique.set(key, item);
    }
    const lines = [...unique.values()].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 5);
    return lines.map(item => [`${item.title} · ${item.date || '日期未记录'} · ${item.status}`, item.link].filter(Boolean).join('\n')).join('\n\n')
      || `当前工作台未找到${args.date ?? '近期'}的${reportLabels[kind] ?? '报告'}。`;
  }

  async function companySchedule(args, context) {
    const { kind, enabled, time, weekday, ...research } = args;
    const path = '/api/briefings/schedule';
    const stop = async () => scheduleReply(reportLabels[kind], await askPath(context, path + '?kind=' + kind, { method: 'DELETE' }));
    if (!enabled && !research.companies) return stop();
    const current = await askPath(context, path + '?kind=' + kind);
    if (!enabled) {
      const companies = current.research?.companies ?? [];
      if (!current.enabled || !research.companies.every(c => companies.includes(c))) return '未找到对应的已启用公司计划，请核对公司名称。';
      const remaining = companies.filter(c => !research.companies.includes(c));
      if (!remaining.length) return stop();
      const updated = await askPath(context, path, { method: 'PUT', data: {
        kind, time: current.time, weekday: current.weekday, enabled: true, research: { ...current.research, companies: remaining },
      } });
      return scheduleReply(reportLabels[kind], updated) + '保留公司：' + remaining.join('、');
    }
    const config = { ...current.research, ...research };
    if (!config.companies?.length) return '请告诉我公司日报或周报需要追踪哪些公司。';
    const plan = await askPath(context, path, {
      method: 'PUT', data: { kind, time: time ?? current.time, weekday: weekday ?? current.weekday, enabled, research: config },
    });
    return scheduleReply(reportLabels[kind], plan);
  }

  async function topicDaily(args, context) {
    const { items } = await askPath(context, '/api/topics');
    const normalize = value => value.normalize('NFKC').trim().toLowerCase();
    const candidates = items.filter(item => !item.deletion && normalize(item.topic.question) === normalize(args.topic));
    if (candidates.length !== 1) return candidates.length ? '找到多个同名专题，请在工作台确认要修改哪一个。' : '没有找到这个专题，请提供工作台上显示的专题名称。';
    const selected = candidates[0], id = z.uuid().parse(selected.topic.topicId);
    const path = `/api/topics/${id}/schedule`;
    const current = await askPath(context, path);
    const name = `「${selected.topic.question}」日报`;
    if (!args.enabled) {
      const app = service.binding.applicationSnapshot?.();
      const currentTopicScope = topicScope(service.feishuSettings(app), app);
      const plan = await askPath(context, path + '?scope=' + encodeURIComponent(currentTopicScope), { method: 'DELETE' });
      return scheduleReply(name, plan);
    }
    const research = current.research ?? {
      question: selected.topic.question, sources: selected.topic.sources?.length ? selected.topic.sources : [DEFAULT_RESEARCH_SOURCE],
      requirements: selected.topic.requirements ?? '',
    };
    const plan = await askPath(context, path, {
      method: 'PUT', data: { time: args.time ?? current.time, enabled: true, lookbackDays: current.lookbackDays, range: args.range ?? current.range,
        research: { ...research, sources: args.sources ?? research.sources, requirements: args.requirements ?? research.requirements } },
    });
    return scheduleReply(name, plan);
  }

  const business = createBusinessActions({ service, askPath, scope, taskReply, documentLink, statusLabels });
  function contextFor({ signal, isCurrent, channel, channelId, input, onConfirmation }) {
    return { signal, channel, channelId, input, onConfirmation, assertCurrent() {
      if (signal.aborted || !isCurrent()) throw new ServiceError(409, wrongScope);
    } };
  }

  return {
    clearConfirmation: business.clearConfirmation,
    async confirm(options) {
      try { return await business.confirm(contextFor(options)); }
      catch (error) {
        return error instanceof ServiceError && error.status < 500 ? error.message : '操作结果尚未确认，请在工作台核对。';
      }
    },
    capture(isCurrent) {
      const app = service.binding.applicationSnapshot?.();
      const root = service.feishuSettings(app);
      const configured = JSON.stringify(service.store.setting('feishu'));
      const accountAndFolder = documentScope(root.folderToken ? root : {}, app);
      return () => {
        const currentApp = service.binding.applicationSnapshot?.();
        const currentRoot = service.feishuSettings(currentApp);
        // The existing create endpoint may discover the configured default
        // folder during the first task. Explicit settings and identity remain fixed.
        return isCurrent() && JSON.stringify(service.store.setting('feishu')) === configured
          && documentScope(root.folderToken ? currentRoot : {}, currentApp) === accountAndFolder;
      };
    },
    async reply(output, options) {
      const { messageKey } = options;
      if (typeof output !== 'string' || !output.trimStart().startsWith('{')) return undefined;
      let raw;
      try { raw = JSON.parse(output); }
      catch { return /"action"\s*:\s*"workbench"/.test(output) ? invalidAction : undefined; }
      if (raw?.action !== 'workbench') return undefined;
      const parsed = envelope.safeParse(raw);
      if (!parsed.success || !messageKey) return invalidAction;
      const { operation } = parsed.data;
      const input = operations[operation].safeParse(parsed.data.args);
      if (!input.success) {
        if (operation === 'start_analysis') return '没能确认友商分析参数，请提供至少两家不同公司的名称和需要对比的维度。';
        if (operation === 'import_material') return '请提供资料网址或工作台本机文件的完整路径。';
        return invalidAction;
      }
      const context = contextFor(options);
      const args = input.data;
      const key = createHash('sha256').update(messageKey).digest('hex');
      try {
        context.assertCurrent();
        if (Object.hasOwn(businessTools, operation)) return await business.run(operation, args, context, key);
        switch (operation) {
          case 'list_reports': return await reports(args, context);
          case 'set_company_schedule': return await companySchedule(args, context);
          case 'set_topic_daily': return await topicDaily(args, context);
          case 'start_company_research': {
            const defaults = preferences(service.store);
            const data = { dimensions: defaults.dimensions, sources: [DEFAULT_RESEARCH_SOURCE], ...args };
            return taskReply(await askPath(context, '/api/industry/tasks', { method: 'POST', data, start: 'X-Start-Briefing-Schedules', key }));
          }
          case 'start_topic_tracking': {
            const data = { sources: [DEFAULT_RESEARCH_SOURCE], ...args };
            return taskReply(await askPath(context, '/api/topics', { method: 'POST', data, start: 'X-Start-Topic-Daily', key }));
          }
        }
      } catch (error) {
        if (error instanceof ServiceError && error.status < 500) return error.message;
        return !operation.startsWith('list_') && !operation.startsWith('get_')
          ? '未能确认操作结果，请先在工作台核对任务或计划状态。'
          : '暂时无法查询工作台数据，请稍后重试。';
      }
    },
  };
}
