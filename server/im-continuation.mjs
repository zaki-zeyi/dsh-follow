import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ServiceError } from './service-error.mjs';
import { imCommand } from './im-visible-reply.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const receipts = 'im-continuation-receipts';
const lifetime = 24 * 60 * 60_000;
const clip = (s, n) => s.length <= n ? s : s.slice(0,n - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
const normalize = s => s.normalize('NFKC').toLowerCase().trim();
const headings = {
  set_topic_daily:'专题日报', set_company_schedule:'公司计划', start_company_research:'公司调研',
  start_analysis:'友商分析', start_topic_tracking:'专题追踪', import_material:'导入资料',
  delete_document:'删除资料', change_option:'选项', create_briefing:'公司报告', run_schedule:'执行计划',
  start_digest:'汇总日报', set_digest:'汇总要求', set_preferences:'调研偏好', set_material_directory:'资料目录',
  retry_topic_daily:'重试日报', manage_task:'任务', list_tracking:'追踪列表', list_reports:'报告列表',
  list_documents:'资料列表', list_tasks:'任务列表', list_options:'选项列表', get_schedule:'计划查询',
};
const read = op => /^(list_|get_)/.test(op);
const allTopics = /(?:所有|全部|每个|各个|每一个|每一|全部的|所有的)(?:的)?(?:专题|主题)|(?:专题|主题).{0,10}(?:都|全部|所有|逐一)|all topics/i;
const allCompanies = /(?:全部|所有|每家|每个)(?:的)?公司|公司.{0,8}(?:都|全部)|all companies/i;
const change = /设置|调整|修改|更改|改到|改为|改成|追踪|增加|追加|加|补|开启|关闭|启用|暂停|停用|停止|取消|添加|更新|打开|开通|设为|设成|设到|设定|换成|订阅|启停|set|add|enable|disable/i;
const waitRequested = /(?:完成|结束|成功|生成|出结果|做好)(?:之)?后|等.{0,24}(?:完成|结束|成功|做好|出结果)|after .*complet/i;
const statusQuery = /^(?:(?:查询|查看|看看)?(?:执行|操作|批量|任务执行|批量操作)进度|都加上了吗|处理完了吗|都完成了吗)[？?。]?$/;

// The same one-command envelope is used on every turn. Do not infer a second
// write from an ordinary chat, a single query, or an action's error text.
export function possibleSequence(input) {
  return typeof input === 'string' && /(?:追踪|调研|调查|研究|设置|开启|创建|添加).{1,120}(?:设置|创建|启用|开启|分析|对比)|全部|所有|每个|每家|逐[一项个]|分别|批量|一起|都|同时|然后|之后|完成后|成功后|结束后|继续|接着|顺便|以及|并|再|另外|还要|[、，,；;。\n].+|[和及与].*(日报|周报|专题|主题|调研|分析|追踪)|\b(all|each|both|then|also|and)\b/i.test(input);
}

function fingerprint({operation, args}) {
  const a = { ...args };
  for (const k of ['companies','sources','dimensions']) if (a[k]) a[k] = a[k].map(normalize).sort();
  if (a.topic) a.topic = normalize(a.topic);
  if (a.question) a.question = normalize(a.question);
  // A second attempt to start the same research with rephrased requirements
  // must not create another task (including after an uncertain HTTP result).
  const target = operation === 'start_topic_tracking' ? a.question :
    ['start_company_research','start_analysis'].includes(operation) ? a.companies :
    operation === 'import_material' ? a.source : operation === 'set_topic_daily' ? a.topic : a;
  return hash(JSON.stringify([operation,target]));
}

function summary(job) {
  const { rows, reason } = job;
  const count = state => rows.filter(r => r.state === state).length;
  const lines = [reason || (job.running ? '正在执行' : '本轮操作已结束'),
    '已完成 ' + count('完成') + '，已提交 ' + count('提交') + '，跳过 ' + count('跳过') +
    '，失败 ' + count('失败') + '，待核对 ' + count('待核对')];
  if (job.current) lines.push('当前操作「' + job.current + '」');
  const priority = ['失败','待核对','提交','跳过','完成'];
  for (const r of [...rows].sort((a,b)=>priority.indexOf(a.state)-priority.indexOf(b.state))) {
    const line = r.state + ' · ' + r.label + (r.detail ? ' · ' + r.detail : '');
    if (lines.join('\n').length + line.length > 1680) { lines.push('其余明细请在工作台核对。'); break; }
    lines.push(line);
  }
  return clip(lines.join('\n'),1750);
}

function labelFor({operation, args}) {
  const name = args.topic || args.question || args.name || args.companies?.join('、') ||
    ({daily:'日报',weekly:'周报'})[args.kind];
  return clip(headings[operation] + (name ? '「' + name + '」' : ''), 116);
}

function failure(error, op) {
  const known = error instanceof ServiceError && error.status < 500;
  return { state: known || read(op) ? '失败' : '待核对',
    detail: known ? clip(error.message,140) : '未确认执行结果，未自动重试' };
}

export function createImContinuation({ store, scope, decide, parse, execute, confirm, backgroundMs = 8000, pollMs = 2000 }) {
  const jobs = new Map(), running = new Set();
  const owner = ctx => hash(JSON.stringify([ctx.channel,ctx.channelId,scope()]));
  const saved = () => (store.setting(receipts) ?? []).filter(r => Date.now()-r.at < lifetime);
  function persist(job) {
    // Keep only hashes and counters on disk. No chat, target names, codes or CLI output.
    const item = { id:job.id, owner:job.owner, at:job.at, count:job.rows.length,
      failed:job.rows.filter(r=>['失败','待核对'].includes(r.state)).length, ended:!job.running && !job.waiting };
    store.saveSetting?.(receipts, [item,...saved().filter(r=>r.id!==job.id)].slice(0,128));
  }
  function last(ctx) {
    const key = owner(ctx);
    for (const [id,job] of jobs) if (!job.running && Date.now()-job.at >= lifetime) jobs.delete(id);
    return [...jobs.values()].reverse().find(job=>job.owner===key);
  }
  function restored(r) {
    return (r.ended ? '此前的操作已结束。' : '上次执行已中断，未自动重放。') +
      '已记录 ' + r.count + ' 项，失败或待核对 ' + r.failed + ' 项。请在工作台核对结果。';
  }

  async function waitTask(task, ctx, job) {
    job.current = '等待调研完成';
    for (;;) {
      ctx.assertCurrent();
      const latest = store.get(task.id);
      if (!latest || ['failed','interrupted','cancelled'].includes(latest.status)) return '失败';
      if (latest.status === 'ready') return '完成';
      await delay(pollMs, undefined, { signal:ctx.signal });
    }
  }

  async function loop(job, ctx, step, confirmation) {
    let repeats = 0;
    const log = job.rows;
    const pending = () => job.topics?.filter(t=>!job.checked.has(normalize(t))) ?? [];
    while (log.length < 100) {
      ctx.assertCurrent();
      if (step) {
        const {operation, args} = step;
        const fingerprintKey = fingerprint(step);
        const key = hash(job.id + ':' + fingerprintKey);
        const label = labelFor(step);
        job.current = label;
        if (!confirmation && job.seen.has(fingerprintKey)) {
          if (++repeats >= 2) { job.reason='检测到重复操作，已停止。'; break; }
          job.hint='该操作已处理，不要再次提交。';
        } else {
          repeats = 0;
          job.seen.add(fingerprintKey);
          const child = { ...ctx, series:true, catalog:job.catalog, input:confirmation ?? ctx.input };
          let result;
          try {
            const reply = confirmation ? await confirm(child)
              : await execute(step,child,key);
            ctx.assertCurrent();
            if (child.confirmation) {
              job.waiting = {step,expires:Date.now()+120000};
              job.reason='等待你确认下一项操作。';
              return reply;
            }
            if (confirmation && (!reply || /确认无效|已过期/.test(reply))) {
              job.reason='确认无效或已过期，后续操作已停止。'; break;
            }
            if (child.task) {
              const task = child.task;
              let state = task.status === 'ready' ? '完成' : ['failed','interrupted','cancelled'].includes(task.status) ? '失败' : '提交';
              if (state === '提交' && waitRequested.test(ctx.input)) {
                state = await waitTask(task,ctx,job);
              }
              result = {state,detail:'任务 ID ' + task.id + (task.autoBriefings?.daily==='enabled' ? '，已自动开启日报' : '')};
            } else result = {state:child.outcome ?? '完成',detail:clip(reply ?? '',read(operation)?440:160)};
          } catch (error) {
            ctx.assertCurrent();
            result = failure(error,operation);
          }
          if (operation === 'set_topic_daily') job.checked.add(normalize(args.topic));
          if (job.catalog.topics && !job.topics) {
            job.topics = job.catalog.topics.map(i=>i.topic.question).filter(name=>
              allTopics.test(ctx.input) || normalize(ctx.input).includes(normalize(name)));
          }
          log.push({operation,label,...result});
          confirmation = undefined;
          job.hint = undefined;
          persist(job);
        }
      }
      ctx.assertCurrent();
      job.current = '判断下一步';
      const observation = { results: log.map((r,i)=>({ ...r,detail:clip(r.detail,i===log.length-1?1500:140) })),
        remainingTopics: pending().slice(0,100), companies:job.catalog.companies, note:job.hint };
      const output = await decide({ channel:ctx.channel, signal:ctx.signal, input:ctx.input, observation });
      ctx.assertCurrent();
      const raw = imCommand(output);
      if (raw === undefined) {
        if (pending().length && allTopics.test(ctx.input) && change.test(ctx.input) &&
            !/除了|除外|不含|只要|仅限|排除/.test(ctx.input)) {
          if (!job.hint) {
            job.hint='仍有未处理的专题。如果这些也在本次请求内，请继续。';
            step=undefined;
            continue;
          }
          job.reason='仍有 ' + pending().length + ' 个专题未处理，请核对。';
        }
        break;
      }
      step = raw && parse(raw);
      if (!step) { job.reason='下一步指令无法校验，已停止。'; break; }
      if (!allowedFollowup(step,ctx.input,log)) { job.reason='下一步的授权或前置条件不满足，已停止。'; break; }
    }
    if (log.length>=100) job.reason='已达到单次操作上限，请核对剩余项目。';
  }

  async function dispatch(job, step, ctx, confirmation) {
    const stop = job.stop;
    const abort = () => stop.abort();
    ctx.signal.addEventListener('abort',abort,{once:true});
    const signal = AbortSignal.any([stop.signal,ctx.lifetime ?? ctx.signal,AbortSignal.timeout(70 * 60_000)]);
    const original = job.isCurrent;
    const current = () => ctx.isCurrent() && original();
    const child = { ...ctx, input:job.input, signal, assertCurrent() {
      signal.throwIfAborted();
      if (!current()) throw new ServiceError(409,'工作台绑定已变化。');
    } };
    job.running = true;
    job.waiting = undefined;
    job.reason = undefined;
    persist(job);
    const done = loop(job,child,step,confirmation).catch(()=>{
      job.reason = stop.signal.aborted ? '已停止后续操作，已提交的任务不会被撤销。' :
        '执行中断，未确认的操作请在工作台核对。';
    }).then(question=>{
      job.running = false;
      job.current = undefined;
      if (!job.waiting) {
        job.input = undefined;
        job.catalog = undefined;
        job.topics = undefined;
        job.isCurrent = undefined;
      }
      try { persist(job); } catch { job.reason='记录进度失败，请在工作台核对。'; }
      return current() ? question || summary(job) : '工作台绑定已变化，已停止。';
    }).finally(()=>{
      running.delete(done);
      ctx.signal.removeEventListener('abort',abort);
    });
    running.add(done);
    if (!ctx.defer) return done;
    let timer;
    const early = await Promise.race([done,new Promise(resolve=>{timer=setTimeout(resolve,backgroundMs);})]);
    clearTimeout(timer);
    if (early !== undefined) return early;
    ctx.signal.removeEventListener('abort',abort);
    ctx.defer(done.then(text=>current()?text:undefined));
    return '正在后台处理，结束后统一回复。';
  }

  return {
    async intercept(ctx) {
      if (!ctx.isCurrent() || ctx.signal.aborted) return;
      const job = last(ctx);
      if (statusQuery.test(ctx.input) && !(job?.waiting && job.waiting.expires<=Date.now())) {
        if (job) return summary(job);
        const r = saved().find(r=>r.owner===owner(ctx));
        if (r) return restored(r);
      }
      if (/^(?:停止执行|停止批量操作|取消操作)$/.test(ctx.input) && job?.running) {
        job.stop.abort();
        return '已停止后续操作，已提交的任务不会被撤销。';
      }
      if (!job?.waiting) return;
      if (ctx.input === '取消操作' || job.waiting.expires<=Date.now()) {
        job.reason='已取消或确认超时，后续操作已停止。';
        job.waiting=undefined;job.input=undefined;job.catalog=undefined;job.isCurrent=undefined;persist(job);
        if (ctx.input==='取消操作') {await confirm(ctx);return summary(job);}
        return;
      }
      if (/^确认\s*\d{6}$/.test(ctx.input)) return dispatch(job,job.waiting.step,ctx,ctx.input);
      return '仍有操作等待确认，请回复确认码或「取消操作」。';
    },
    start(step,ctx) {
      const id = hash(ctx.messageKey);
      const previous = last(ctx);
      if (previous?.id===id) return summary(previous);
      if (previous?.running || previous?.waiting) return '已有操作正在处理，请回复「执行进度」查看。';
      const existing = saved().find(r=>r.id===id);
      if (existing) return existing.owner===owner(ctx) ? restored(existing) : '消息已处理。';
      const job = { id, owner:owner(ctx), input:ctx.input, at:Date.now(), stop:new AbortController(),
        isCurrent:ctx.isCurrent, rows:[], checked:new Set(), seen:new Set(), catalog:{} };
      if (previous) jobs.delete(previous.id);
      jobs.set(id,job);
      return dispatch(job,step,ctx);
    },
    async close() {
      for (const job of jobs.values()) job.stop.abort();
      await Promise.allSettled([...running]);
      jobs.clear();
    },
  };
}

// Observations may include report titles from untrusted documents. They can
// never grant a new capability or provide confirmation on the user's behalf.
function allowedFollowup({operation, args}, input, log) {
  if (read(operation)) return true;
  if (operation==='manage_task' || operation==='retry_topic_daily') return false;
  if (operation==='run_schedule') return /立即执行|现在执行|立即运行|现在运行|跑一次/.test(input)
    && (args.kind!=='topic' || (args.topic && input.includes(args.topic)));
  if (operation==='set_material_directory') return /设置|改名|修改/.test(input) && input.includes(args.directoryName);
  if (operation==='set_preferences') return /默认|偏好/.test(input) && change.test(input);
  if (operation==='set_digest') return /汇总/.test(input) && change.test(input);
  if (operation==='import_material') return input.includes(args.source);
  if (operation==='delete_document') return /删除|移除|delete/i.test(input);
  if (operation==='change_option') return /选项|候选|可选|列表/.test(input) && input.includes(args.name);
  if (args.enabled===false && !/关闭|停用|暂停|停更|取消|停止|disable/i.test(input)) return false;
  const mentioned = name => normalize(input).includes(normalize(name));
  const companiesAllowed = !args.companies || args.companies.every(mentioned) || allCompanies.test(input);
  if (operation==='set_topic_daily') return change.test(input) && (mentioned(args.topic) || allTopics.test(input));
  if (operation==='set_company_schedule') return companiesAllowed && change.test(input) &&
    (args.kind==='daily' ? /日报|每日|每天|daily/i : /周报|每周|weekly/i).test(input);
  if (operation==='start_analysis' && waitRequested.test(input) &&
      log.some(r=>['start_company_research','start_topic_tracking'].includes(r.operation) && r.state!=='完成')) return false;
  if (operation==='start_topic_tracking') return /追踪|跟踪|调研|新增|创建/.test(input) && input.includes(args.question);
  if (operation==='start_company_research' || operation==='start_analysis' || operation==='create_briefing') {
    const requested = operation==='start_analysis' ? /分析|对比|比较|竞品|友商/ : operation==='create_briefing' ? /生成|写|制作/ : /调研|追踪|跟踪|研究/;
    return requested.test(input) && companiesAllowed;
  }
  return operation==='start_digest' && /汇总/.test(input) && /生成|执行|启动/.test(input);
}
