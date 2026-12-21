import { randomInt } from 'node:crypto';
import { z } from 'zod';
import { analysisInputSchema } from './analysis.mjs';
import { internalMaterialInputSchema, internalDirectorySchema } from './internal-materials.mjs';
import { industryInputSchema, preferences, preferencesSchema } from './industry.mjs';
import { documentScope, taskDocumentRemoved } from './document-deletion-state.mjs';
import { topicScope, topicDeletionKey } from './topics.mjs';
import { ServiceError } from './service-error.mjs';

const name = z.string().trim().min(1).max(300).regex(/^[^\x00-\x1f]+$/);
const page = z.number().int().min(1).max(10000).default(1);
const kind = z.enum(['daily', 'weekly']);
const id = z.uuid();
const field = z.enum(['companies', 'dimensions', 'sources']);
const documents = z.enum(['topic', 'company', 'analysis', 'internal', 'daily', 'weekly']);
const tool = (help, shape) => ({ help, schema: z.object(shape).strict() });
const analysis = analysisInputSchema.omit({ prompt: true }).partial({ dimensions: true });
const material = internalMaterialInputSchema.omit({ directoryName: true, prompt: true });

export const businessTools = {
  list_tracking: tool('查看追踪的 kind=topic 专题或 company 公司资料及计划，page 可选，从1开始，refresh=true 刷新云端', {
    kind: z.enum(['topic', 'company']), page, refresh: z.boolean().optional(),
  }),
  list_documents: tool('查 kind=analysis 友商分析或 internal 其他资料，page、refresh 可选', {
    kind: z.enum(['analysis', 'internal']), page, refresh: z.boolean().optional(),
  }),
  delete_document: tool('预览删除范围。kind=company 公司资料/topic 专题及日报/analysis 友商分析/internal 其他资料/daily 公司日报/weekly 公司周报，name 完整标题。删除由私聊本人确认后生效，停更由计划接口处理', { kind: documents, name }),
  start_analysis: { help: '启动友商分析。companies 至少两个不同公司名数组，dimensions 对比维度数组、requirements 文字可选', schema: analysis },
  import_material: { help: '导入其他资料。source 必须是本条消息原样提供的完整网址或工作台本机绝对路径，sourceType=url 或 local，requirements 可选。本机文件上传需本人确认', schema: material },
  set_material_directory: tool('设置其他资料目录名 directoryName', { directoryName: internalDirectorySchema }),
  list_tasks: tool('查任务进度、结果链接。可选 id 为任务 UUID，或 page 页码', { id: id.optional(), page }),
  manage_task: tool('指定任务 id 和 mode=cancel 停止/research 重试调研/publish 重试发布/reconcile 核对其他资料/notify 重发通知', { id, mode: z.enum(['cancel','research','publish','reconcile','notify']) }),
  get_schedule: tool('查看 kind=daily 公司日报/weekly 公司周报/topic 专题日报计划，专题需 topic 全名', { kind: z.enum(['daily','weekly','topic']), topic: name.optional() }),
  run_schedule: tool('立即执行已启用计划，kind=daily/weekly/topic，专题需 topic 全名', { kind: z.enum(['daily','weekly','topic']), topic: name.optional() }),
  create_briefing: tool('生成一次公司报告，kind=daily/weekly，companies 公司数组，dimensions、sources 数组和 requirements 文字可选', {
    kind, ...preferencesSchema.partial().shape, companies: industryInputSchema.shape.companies, requirements: z.string().max(2000).optional(),
  }),
  start_digest: tool('生成专题汇总日报', {}),
  set_digest: tool('设置汇总日报其他要求 requirements 文字', { requirements: z.string().trim().max(2000) }),
  retry_topic_daily: tool('重试失败专题日报，指定 topic 全名和 date YYYY-MM-DD，all=true 表示全部，仅重试北京时间当日应发送的日报', { all: z.boolean().optional(), topic: name.optional(), date: z.iso.date().optional() }),
  list_options: tool('查看可选 field=companies 公司/dimensions 维度/sources 信源，page 可选', { field, page }),
  change_option: tool('修改可选项，field=companies/dimensions/sources，mode=add/remove，name 选项名，移除选项不会删除资料', { field, mode: z.enum(['add','remove']), name }),
  set_preferences: { help: '设置公司调研默认选项，dimensions、sources 数组至少一个', schema: preferencesSchema.partial().refine(v => v.sources || v.dimensions) },
};

function unique(items, title, label) {
  const norm = s => s?.normalize('NFKC').toLowerCase().trim();
  const matches = items.filter(item => norm(label(item)) === norm(title));
  if (matches.length !== 1) throw new ServiceError(409, matches.length ? '有多个同名条目，请在工作台核对。' : '未找到对应条目，请提供工作台显示的完整名称。');
  return matches[0];
}

function paginate(lines, number) {
  if (!lines.length) return '当前工作台没有相关记录。';
  const pages = [''];
  for (const line of lines) {
    if (pages.at(-1).length + line.length > 1500 && pages.at(-1)) pages.push('');
    pages[pages.length - 1] += line.slice(0, 1500) + '\n';
  }
  return (pages[number - 1] ?? '本页没有记录。\n') + '共 ' + lines.length + ' 条 · 第 ' + number + '/' + pages.length + ' 页';
}

export function createBusinessActions({ service, askPath, scope, taskReply, documentLink, statusLabels }) {
  // A proof belongs to one live connection and directory. Never accept a model-supplied code.
  const pending = new Map();
  function propose(ctx, description, execute) {
    if (!ctx.channelId || !ctx.channel || description.length > 1650) return '无法完整显示操作范围，请在工作台核对。';
    const code = String(randomInt(100000, 1000000));
    const item = { code, execute, scope: scope(), channelId: ctx.channelId, expires: Date.now() + 120000 };
    pending.set(ctx.channel, item);
    setTimeout(() => {
      if (pending.get(ctx.channel) === item) pending.delete(ctx.channel);
    }, 120000).unref();
    const reply = description + '\n如确认，请在两分钟内单独回复「确认 ' + code + '」。回复「取消操作」可放弃。';
    if (!ctx.onConfirmation) return reply;
    ctx.onConfirmation(reply);
    return description + ' 等待本人在私聊中确认，尚未执行。';
  }
  async function confirm(ctx) {
    const match = /^确认\s*([0-9]{6})$/.exec(ctx.input);
    const item = pending.get(ctx.channel);
    if (!match && (ctx.input !== '取消操作' || !item || item.channelId !== ctx.channelId)) return;
    pending.delete(ctx.channel);
    if (!match) return '已取消待确认操作。';
    if (!item || item.channelId !== ctx.channelId || item.scope !== scope() || item.expires <= Date.now() || item.code !== match[1])
      return '确认无效或已过期，请重新发起操作。';
    ctx.assertCurrent();
    return item.execute(ctx);
  }

  async function run(op, args, ctx, key) {
    const get = path => askPath(ctx, path);
    const post = (path, data) => askPath(ctx, path, { method: 'POST', data, key });
    const put = (path, data) => askPath(ctx, path, { method: 'PUT', data });
    const app = service.binding.applicationSnapshot?.();
    const root = service.feishuSettings(app);
    const space = topicScope(root, app);
    const refresh = args.refresh ? '?refresh=true' : '';
    const topic = async title => {
      if (!title) throw new ServiceError(400, '请提供专题全名。');
      const { items } = await get('/api/topics');
      return id.parse(unique(items.filter(i => !i.deletion), title, i => i.topic.question).topic.topicId);
    };
    const docs = async kind => {
      if (kind === 'company') return (await get('/api/industry/library' + refresh)).companies.map(c => ({ title: c.name, url: c.url, target: c.url }));
      if (kind === 'analysis') {
        const data = await get('/api/analysis/reports' + refresh);
        return [...data.reports, ...(data.tasks ?? [])].map(r => ({ ...r, target: r.url || r.taskId }));
      }
      const data = await get(kind === 'internal' ? '/api/internal-materials' + refresh : '/api/briefings?kind=' + kind);
      return data.items.filter(t => {
        const task = service.store.get(t.id);
        return !task || inScope(task);
      }).map(t => ({
        title: t.publication?.sourceTitle || t.internal?.sourceLabel || t.direction, status: t.status,
        url: t.publication?.url, minutes: t.publication?.minutesUrl, target: t.id,
      }));
    };
    function inScope(t) {
      return t?.feishuRoot && documentScope(t.feishuRoot, t.feishuApp) === scope() && !taskDocumentRemoved(service.store, t)
        && !(t.topic && service.store.setting(topicDeletionKey(root, app, t.topic.topicId)));
    }
    switch (op) {
      case 'list_tracking': {
        if (args.kind === 'topic') {
          const { items } = await get('/api/topics' + refresh);
          return paginate(items.filter(i => !i.deletion).map(i => [
            i.topic.question, i.schedule?.enabled ? '日报 ' + i.schedule.time : '日报未启用',
            (i.schedule?.research?.sources ?? i.topic.sources)?.join('、'), documentLink(i.totalReport?.publication?.url),
          ].filter(Boolean).join(' · ')), args.page);
        }
        const companies = new Map((await docs('company')).map(c => [c.title, [documentLink(c.url)]]));
        for (const k of ['daily','weekly']) {
          const plan = await get('/api/briefings/schedule?kind=' + k);
          if (plan.enabled) for (const company of plan.research.companies)
            companies.set(company, [...(companies.get(company) ?? []), (k === 'daily' ? '日报 ' : '周报 ') + plan.time]);
        }
        return paginate([...companies].map(([company, info]) => [company, ...info].filter(Boolean).join(' · ')), args.page);
      }
      case 'list_documents':
        return paginate((await docs(args.kind)).map(d => [d.title, statusLabels[d.status], documentLink(d.url), documentLink(d.minutes)].filter(Boolean).join(' · ')), args.page);
      case 'delete_document': {
        const isTopic = args.kind === 'topic';
        const target = isTopic ? await topic(args.name) : unique(await docs(args.kind), args.name, d => d.title).target;
        const path = isTopic ? '/api/topics/' + target : '/api/document-deletions/' + args.kind;
        const data = isTopic ? { scope: space } : { scope: scope(), target };
        const plan = await get(path + (isTopic ? '/deletion?' : '?') + new URLSearchParams(data));
        if (!plan.confirmation || plan.scope !== data.scope) return '删除范围无法确认，请在工作台核对。';
        const detail = isTopic ? '将停止专题日报，删除初始总报 ' + plan.totalCount + ' 份、日报 ' + plan.dailyCount + ' 份'
          : '关联文档 ' + plan.documents.length + ' 份' + (args.kind === 'company' ? '，保留公司日报和周报计划' : '');
        return propose(ctx, '删除「' + args.name + '」？' + detail + '，涉及的云文档将移入飞书回收站。', async current => {
          const result = await askPath(current, path, { method: 'DELETE', data: { ...data, confirmation: plan.confirmation, confirmed: true } });
          return result.status === 'deleted' ? '已删除「' + args.name + '」。' : '删除尚未完成，请在工作台继续核对。';
        });
      }
      case 'start_analysis':
        return taskReply(await post('/api/analysis/tasks', { dimensions: preferences(service.store).dimensions, ...args }));
      case 'import_material': {
        if (!ctx.input?.includes(args.source)) return '请在本条消息中提供完整资料链接或工作台本机文件绝对路径。';
        const upload = async current => taskReply(await askPath(current, '/api/internal-materials', { method: 'POST', data: args, key }));
        return args.sourceType === 'local' ? propose(ctx, '将读取本机文件并按工作台规则上传至飞书：' + args.source, upload) : upload(ctx);
      }
      case 'set_material_directory':
        return '其他资料目录已设置为 ' + (await put('/api/internal-materials/settings', args)).directoryName;
      case 'list_tasks': {
        const tasks = args.id ? [service.store.get(args.id)] : service.store.list();
        return paginate(tasks.filter(inScope).map(t => [
          taskReply(t), documentLink(t.analysisReport?.url || t.publication?.url), documentLink(t.publication?.minutesUrl),
          ...(t.publication?.companies ?? []).map(c => documentLink(c.url)),
        ].filter(Boolean).join('\n')), args.page);
      }
      case 'manage_task': {
        const t = service.store.get(args.id);
        if (!inScope(t)) return '当前工作台找不到该任务。';
        const path = '/api/tasks/' + args.id;
        if (args.mode === 'cancel') return taskReply(await post(path + '/cancel'));
        if (args.mode === 'notify') {
          const base = t.internal ? 'internal-materials' : t.topic ? 'topics' : t.briefing ? 'briefings' : null;
          if (!base) return '此任务不支持重发通知。';
          await post('/api/' + base + '/' + args.id + '/notify');
          return '已处理重发通知请求。';
        }
        if (args.mode === 'reconcile') {
          if (!t.internal) return '请选择其他资料任务。';
          await post('/api/internal-materials/' + args.id + '/reconcile');
          return taskReply(service.store.get(args.id));
        }
        return taskReply(await post(path + '/retry', { stage: args.mode }));
      }
      case 'get_schedule': {
        const plan = await get(args.kind === 'topic' ? '/api/topics/' + await topic(args.topic) + '/schedule' : '/api/briefings/schedule?kind=' + args.kind);
        return [args.topic || (args.kind === 'weekly' ? '公司周报' : '公司日报'), plan.enabled ? '已开启' : '未开启',
          args.kind === 'weekly' && '周' + plan.weekday, plan.time, plan.research?.companies?.join('、'),
          plan.research?.sources?.length && '信源：' + plan.research.sources.join('、'),
          plan.research?.dimensions?.length && '维度：' + plan.research.dimensions.join('、'),
          plan.range && JSON.stringify(plan.range), plan.research?.requirements].filter(Boolean).join(' · ');
      }
      case 'run_schedule':
        return taskReply(await (args.kind === 'topic' ? post('/api/topics/trigger/' + await topic(args.topic), { scope: space }) : post('/api/briefings/trigger/' + args.kind)));
      case 'create_briefing': return taskReply(await post('/api/briefings', { ...preferences(service.store), ...args }));
      case 'start_digest': {
        const result = await post('/api/topics/digest/start', { scope: space });
        return result.task ? taskReply(result.task) : '汇总日报状态：' + result.status;
      }
      case 'set_digest':
        await put('/api/topics/digest/settings', { ...args, scope: space });
        return '已保存汇总日报要求。';
      case 'retry_topic_daily': {
        if (args.all ? args.topic || args.date : !args.topic || !args.date) return '请明确重试全部，或指定专题及日期。';
        const result = args.all ? await post('/api/topics/retry-failed-dailies', { scope: space })
          : await post('/api/topics/' + await topic(args.topic) + '/daily-retry', { scope: space, date: args.date });
        return '已受理 ' + result.accepted + ' 条，未受理 ' + result.rejected.length + ' 条。';
      }
      case 'list_options':
      case 'change_option': {
        const company = args.field === 'companies';
        const path = company ? '/api/industry/company-options' : '/api/industry/preference-options';
        if (op === 'list_options') return paginate((await get(path))[args.field], args.page);
        const change = async current => {
          const result = await askPath(current, path + (company ? '' : '/' + args.field), { method: args.mode === 'remove' ? 'DELETE' : 'POST', data: { name: args.name } });
          return args.name + (result[args.field].includes(args.name) ? ' 在可选列表中。' : ' 已不在可选列表中。');
        };
        return args.mode === 'remove' ? propose(ctx, '从可选列表移除「' + args.name + '」？不删除资料。', change) : change(ctx);
      }
      case 'set_preferences':
        await put('/api/industry/preferences', { ...preferences(service.store), ...args });
        return '已保存公司调研默认选项。';
    }
  }
  return { run, confirm, clearConfirmation: channel => pending.delete(channel) };
}
