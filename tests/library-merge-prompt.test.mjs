import { test } from 'node:test';
import assert from 'node:assert/strict';
import { briefingCloudPrompt } from '../server/briefings.mjs';
import { industryCloudPrompt } from '../server/industry-prompt.mjs';
import { briefingPrompt } from '../server/briefing-prompt.mjs';
import { companyTaskInput, industryPrompt } from '../server/industry.mjs';
import { internalMaterialPrompt, internalMaterialCloudPrompt } from '../server/internal-materials.mjs';
import { topicDailyPrompt, withTopicTotalMerge } from '../server/topic-defaults.mjs';
import { topicTask, topicCloudPrompt } from '../server/topics.mjs';
import { libraryMergeRules, topicMergeRules, withLibraryMergeRules, withTopicMergeRules } from '../server/library-merge-prompt.mjs';
import { BriefingSchedules, briefingTask } from '../server/briefings.mjs';
import { queuedSavePrompt } from '../server/queued-save-prompt.mjs';
import { libraryMergeBlock, reportRequirements } from './fixtures/prd-9159-prompts.mjs';

const meta = { deliveryPath: 'delivery.json', deliveryRequestId: 'request-fixture' };
const check = prompt => {
  assert.match(prompt, /必须先完整读取目标公司文档/);
  assert.match(prompt, /维度—条目—事实—时间—来源/);
  assert.match(prompt, /条目级变更计划/);
  assert.match(prompt, /只用于会话审阅，禁止写入公司文档/);
  assert.match(prompt, /重复事实不新增段落/);
  assert.match(prompt, /补充信息更新原条目并保留全部来源/);
  assert.match(prompt, /状态更新保留旧状态、旧时间和来源/);
  assert.match(prompt, /【信息冲突】/);
  assert.match(prompt, /禁止在文档末尾新增“增量更新”/);
  assert.match(prompt, /修改完成后重新读取受影响的章节/);
};

test('日报写回全量信息库时要求先读整篇并原地条目级合并', () => {
  const task = {
    prompt: '生成日报',
    direction: '日报 · 测试区间',
    briefing: { kind: 'daily', companies: ['后摩智能'], dimensions: ['融资'], sources: ['公司官网'], requirements: '', window: { display: '测试区间', start: '2026-11-05T00:00:00Z', end: '2026-11-05T16:00:00Z' } },
    feishuRoot: { rootName: '行研工作台' },
    industryLibrary: { companies: [] },
    publication: {},
    feishuApp: { mode: 'default' },
  };
  check(briefingCloudPrompt(task, meta));
});

test('手动更新全量信息库时使用同一套原地合并规则', () => {
  const task = {
    prompt: '更新全量信息库',
    industry: { companies: ['后摩智能'], dimensions: ['融资'], sources: ['公司官网'], requirements: '' },
    feishuRoot: { rootName: '行研工作台' },
    industryLibrary: { companies: [] },
    feishuApp: { mode: 'default' },
    runs: [],
  };
  check(industryCloudPrompt(task, meta));
});

test('PRD6771 公司调研、日报、周报、其他资料默认提示词使用全量信息', () => {
  const input = { companies: ['后摩智能'], dimensions: ['融资'], sources: ['全网'], requirements: '' };
  const tasks = [industryPrompt(input), ...['daily', 'weekly'].map(kind => briefingPrompt({ ...input, kind }, { display: '测试区间' }))];
  for (const prompt of tasks) {
    assert.match(prompt, /自动去重合并保存到飞书云盘.*【全量信息】/);
    assert.doesNotMatch(prompt, /全量信息库/);
  }
  assert.match(internalMaterialPrompt({}), /合并保存到飞书云盘【全量信息】对应的公司资料中/);
  assert.doesNotMatch(internalMaterialPrompt({}), /全量信息库/);
  const expected = `帮我对【后摩智能】在【全网】进行【融资】的调研，并满足【无其他要求】，自动去重合并保存到飞书云盘【全量信息】中。并呈现本次更新摘要`;
  assert.equal(industryPrompt(input), expected);
  assert.equal(companyTaskInput(input).prompt, expected);
  assert.equal(companyTaskInput({...input,prompt:'自定义：只补融资并保留来源链接。'}).prompt, '自定义：只补融资并保留来源链接。');
  assert.equal(companyTaskInput(input).direction, '更新全量信息 · 1 家公司');
});

test('PRD4821 原文默认提示和原生保存约束分开，旧任务与自定义不被替换', () => {
  const input={companies:['后摩智能'],dimensions:['融资'],sources:['公司官网'],requirements:'保留人工备注'};
  const exec = task => queuedSavePrompt({feishuApp:{mode:'default'}, ...task}, {queuedSavePath:'submit.mjs',queuedSaveConfig:'save.json'});
  assert.match(exec(companyTaskInput(input)), /全量信息按配置的维度合并到原位置/);
  for (const kind of ['daily','weekly']) {
    const task=briefingTask({...input,kind},new Date('2026-11-07T02:00:00Z'));
    const native = exec(task);
    assert.ok(native.startsWith(task.prompt));
    assert.match(native, /只读操作.*不要直接修改飞书资源/);
    assert.match(native, /披露日、事件发生日和入库日/);
    assert.doesNotMatch(exec({...task,prompt:'原来的在途提示词。'}), /披露日、事件发生日和入库日/);
  }
  const internal={source:'https://example.feishu.cn/docx/Source',requirements:'核对数字'};
  const text=internalMaterialPrompt(internal);
  assert.ok(text.includes(`。\n${libraryMergeBlock}\n【逐字稿规则】`));
  assert.match(exec({internal,prompt:text}), /不把逐字稿或会议纪要整体追加/);
});

test('原生重试保留旧版默认 Prompt 快照和执行约束', () => {
  const research = { companies:['后摩智能'], dimensions:['融资'], sources:['公司官网'], requirements:'保留人工备注' };
  const now = new Date('2026-11-07T02:00:00Z');
  const oldReportReferences = '【报告内容要求】同【启动公司调研】\n【信息来源显示格式】同【启动公司追踪】';
  const internal = { source:'https://example.feishu.cn/docx/Source', requirements:'核对数字' };
  const topic = topicTask({ question:'推理芯片', sources:['公司官网'], requirements:'列出发布时间' }, now);
  const cases = [
    ['company', companyTaskInput(research), prompt => prompt + '\n' + reportRequirements,
      '全量信息按配置的维度合并到原位置，不新增“增量更新”章节。'],
    ...['daily','weekly'].map(kind => [kind, briefingTask({ ...research, kind }, now),
      prompt => prompt.replace(reportRequirements, oldReportReferences),
      '按公司和配置维度分条组织动态，每条紧跟原始来源链接，保留披露日、事件发生日和入库日。无更新的公司不列出；标明资料缺口，不把资料不足误作无更新。已有公司文档先只读核对，提交独立新事实；平台按原位置合并并核对，保留历史、来源及人工备注。飞书通知由工作台发送，不自行发消息。']),
    ['materials', { internal, prompt:internalMaterialPrompt(internal) },
      prompt => prompt.replace(`\n${libraryMergeBlock}`, '【全量信息合并规则】：同日报的【全量信息合并规则】。'),
      '若涉及已配置的公司，先只读核对已有可访问的公司资料，逐条提交事实及来源，保留有冲突的双方证据；平台按原位置合并，不把逐字稿或会议纪要整体追加到公司文档。'],
    ['topic daily', topic, prompt => prompt.replace(reportRequirements, oldReportReferences)
      .replace(`\n${libraryMergeBlock}`, '【合并规则】同【全量信息合并规则】。'),
      '本期日报单独成文；如有总报，先只读核对既有事实。由平台将新事实按条目去重合并到已有总报，保留原文和人工内容，不把日报整篇追加到总报。'],
  ];
  const exec = task => queuedSavePrompt({ feishuApp:{ mode:'default' }, ...task }, { queuedSavePath:'submit.mjs', queuedSaveConfig:'save.json' });
  for (const [kind, task, previous, guard] of cases) {
    const prompt = previous(task.prompt);
    assert.notEqual(prompt, task.prompt, kind);
    const stored = Object.freeze({ ...task, prompt });
    const retry = exec(stored);
    assert.ok(retry.startsWith(prompt + '\n\n'), kind);
    assert.equal(retry.split('\n\n').filter(section => section === guard).length, 1, kind);
    assert.ok(exec(task).split('\n\n').includes(guard), kind);
    assert.ok(!exec({ ...stored, prompt:prompt + '\n请按我的要求逐条核对。' }).split('\n\n').includes(guard), kind);
  }
});

test('PRD4821 内部资料自定义及旧提示词不能漏过完整合并规则，不重复注入', () => {
  const internal={sourceType:'url',source:'https://example.feishu.cn/docx/Source',sourceLabel:'访谈',directoryName:'内部资料'};
  const custom='请特别核对芯片参数，保留我的研究要求。\n【全量信息库合并规则（强制）】';
  const task={internal,prompt:custom,feishuApp:{mode:'default'},industryLibrary:{companies:[]}};
  const prompt=internalMaterialCloudPrompt(task,meta);check(prompt);assert.ok(prompt.includes(custom));
  const generated=internalMaterialPrompt(internal);
  const final=internalMaterialCloudPrompt({...task,prompt:generated},meta);
  assert.equal(final.split(libraryMergeRules.trim()).length-1,1);
  assert.equal(withLibraryMergeRules(withLibraryMergeRules(custom)),withLibraryMergeRules(custom));
  assert.match(final,/无命中不创建全量信息目录/);
});

test('PRD4821 专题日报将完整规则应用于总报，保留自定义要求、原链接与独立日报', () => {
  const v={question:'agent harness',sources:['公司官网'],requirements:'比较运行成本'};
  const generated=topicDailyPrompt(v);
  assert.ok(generated.includes(`。\n${libraryMergeBlock}\n${reportRequirements}`));
  assert.ok(!generated.includes(topicMergeRules.trim()));
  const old='调研 {{时间范围}}，重点比较运行成本。\n每日日报信息去重增量保存到【本专题调研】的总报。';
  const upgraded=withTopicTotalMerge(old);
  assert.equal(withTopicTotalMerge(upgraded),upgraded);
  assert.match(upgraded,/重点比较运行成本/);assert.match(upgraded,/去重合并保存/);
  const task={...topicTask({...v,prompt:old},new Date('2026-11-16T01:00:00Z')),feishuApp:{},publication:{}};
  const actual=topicCloudPrompt(task,meta);
  assert.ok(actual.includes(topicMergeRules.trim()));
  assert.match(actual,/必须先完整读取目标专题总报/);
  assert.match(actual,/禁止把本次调研摘要或专题日报整体追加到专题总报/);
  assert.match(actual,/已有总报必须复用原链接/);
  assert.match(actual,/两份文档都读回核对后才能回传 published/);
  assert.doesNotMatch(actual,/确认后才更新公司索引/);
  const configured=topicCloudPrompt({...task,prompt:generated},meta);
  assert.equal(configured.split(topicMergeRules.trim()).length-1,1);
  const newDaily=topicTask(v,new Date('2026-11-16T01:00:00Z'));
  const queued = daily => queuedSavePrompt({...daily,feishuApp:{mode:'default'}}, {queuedSavePath:'submit.mjs',queuedSaveConfig:'save.json'});
  assert.match(queued(newDaily), /由平台将新事实按条目去重合并到已有总报/);
  assert.doesNotMatch(queued(task), /由平台将新事实按条目去重合并到已有总报/);
});

test('PRD4821 旧定时配置不覆盖默认模板，保留其他要求、启停和时间', () => {
  const oldPrompt='重点研究最近产品性能，区间 {{时间范围}}。';
  const research={companies:['后摩智能'],dimensions:['融资'],sources:['公司官网'],requirements:'保留原始证据',prompt:oldPrompt};
  const saved={plans:{daily:{kind:'daily',time:'10:10',enabled:true,research},weekly:{kind:'weekly',time:'11:20',weekday:5,enabled:false,research}}};
  const service={store:{setting:()=>saved}};
  const schedules=new BriefingSchedules(service,{},'http://localhost');
  for(const kind of ['daily','weekly']){
    const plan=schedules.get(kind);
    assert.equal(plan.research.prompt, undefined);
    assert.match(briefingTask({...plan.research,kind}).prompt, /【保留原始证据】/);
    assert.equal(plan.time,saved.plans[kind].time);assert.equal(plan.enabled,saved.plans[kind].enabled);
    assert.equal(saved.plans[kind].research.prompt,oldPrompt);
  }
});

test('PRD4896 新状态附时间及来源链接，上一版完整规则原位升级且保留用户要求',()=>{
  const legacy=libraryMergeRules.replace('【全量信息合并规则】','【全量信息库合并规则】');
  const oldest=legacy.replace('【全量信息库合并规则】','【全量信息库合并规则（强制）】').replace('同时写入新状态、时间和来源','同时写入新状态和时间').replace('每条条目紧跟来源链接及对应时间，保留已有人工备注。\n','');
  for (const old of [legacy, oldest]) {
    const prompt=withLibraryMergeRules('重点研究产品历史。\n'+old+'\n保留原始要求。');
    assert.match(prompt,/重点研究产品历史/);assert.match(prompt,/保留原始要求/);
    assert.match(prompt,/同时写入新状态、时间和来源/);assert.match(prompt,/每条条目紧跟来源链接及对应时间/);
    assert.doesNotMatch(prompt,/全量信息库|（强制）/);assert.equal(prompt.split('【全量信息合并规则】').length-1,1);
    assert.equal(withLibraryMergeRules(prompt),prompt);
  }
  const previousTopic=topicMergeRules.replace('【专题总报合并规则】','【专题总报合并规则（强制）】').replace('同时写入新状态、时间和来源','同时写入新状态和时间').replace('每条条目紧跟来源链接及对应时间，保留已有人工备注。\n','');
  const next=withTopicMergeRules(previousTopic);assert.equal(next,topicMergeRules);assert.equal(withTopicMergeRules(next),next);
});
