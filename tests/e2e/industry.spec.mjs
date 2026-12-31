import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
test('工作台侧栏标语与页面副标题', async ({page}) => {
  await page.goto('/?view=library');
  const tagline = page.locator('.industry-side-bottom .industry-side-tagline');
  await expect(tagline).toBeVisible();
  await expect(tagline).toHaveText('你关注的，才是重要的！');
  await expect(tagline).toHaveCSS('font-size', '14px');
  const heading = page.locator('.industry-heading');
  await expect(heading).toContainText('追踪公司最新信息，自动聚合总库，长期沉淀信息库。');
  for (const [pageName, subtitle] of [
    [/^友商分析(?: \d+)?$/, '定制比较方式，对比公司差距'],
    [/^其他资料$/, '导入现有报告、录音、会议纪要、智能聚合到【公司档案】'],
    [/^主题追踪$/, '定制主题要求，每日追踪信息。'],
  ]) {
    await page.getByRole('navigation', {name:'研究空间'}).getByRole('button', {name:pageName}).click();
    await expect(heading).toContainText(subtitle);
  }
});

test('侧栏 Star 链接只打开 GitHub 仓库并保留工作台', async ({page, context}) => {
  const repository = 'https://github.com/zaki-zeyi/dsh-follow';
  await context.route(repository, route => route.fulfill({contentType:'text/plain', body:'Repository fixture'}));
  await page.goto('/?view=library');
  const workbenchUrl = page.url();
  const star = page.getByRole('link', {name:'🌟点个Star支持一下'});
  await expect(page.locator('.industry-brand + .industry-star-link')).toBeVisible();
  await expect(star).toHaveAttribute('href', repository);
  await expect(star).toHaveAttribute('rel', 'noopener noreferrer');
  await star.focus();
  const [opened] = await Promise.all([context.waitForEvent('page'), star.press('Enter')]);
  await expect(opened).toHaveURL(repository);
  expect(await opened.evaluate(() => window.opener === null)).toBe(true);
  await expect(page).toHaveURL(workbenchUrl);
  await expect(page.getByRole('heading', {name:'公司档案',exact:true})).toBeVisible();
});

test('完整公司调研流程：默认配置、自定义持久化、Prompt 预览、文档卡片、冲突和历史',async({page,request})=>{
 await page.goto('/?view=library');await expect(page.getByRole('heading',{name:'公司档案',exact:true})).toBeVisible();
 await page.locator('.industry-heading').getByRole('button',{name:'启动公司追踪',exact:true}).click();
 const dialog=page.getByRole('dialog',{name:'启动公司追踪',exact:true});
  const companyGroup=dialog.getByRole('group',{name:'调研公司'}),sourceGroup=dialog.getByRole('group',{name:'数据源'});
  await expect(dialog.getByText(/超过 60 分钟未完成时标记失败/)).toBeVisible();
   await expect(dialog.getByText('0 家公司 · 5 个维度 · 1 个信源')).toBeVisible();
  await expect(companyGroup.getByRole('checkbox')).toHaveCount(17);
  await expect(companyGroup.locator(':checked')).toHaveCount(0);
  await expect(sourceGroup.getByRole('checkbox',{name:'全网',exact:true})).toBeChecked();
  await expect(sourceGroup.locator(':checked')).toHaveCount(1);
  await expect(sourceGroup.getByRole('checkbox',{name:'企查查',exact:true})).not.toBeChecked();
  await expect(dialog.getByLabel('任务 Prompt',{exact:false})).toHaveValue(/并呈现本次更新摘要$/);
 await dialog.getByRole('textbox',{name:'自定义调研维度'}).fill('客户与合作伙伴');await dialog.getByRole('group',{name:'调研维度'}).getByRole('button',{name:'＋ 添加'}).click();await expect(dialog.getByRole('checkbox',{name:'客户与合作伙伴'})).toBeChecked();
 await dialog.getByRole('textbox',{name:'自定义数据源'}).fill('公司官方网站');await dialog.getByRole('group',{name:'数据源'}).getByRole('button',{name:'＋ 添加'}).click();await expect(dialog.getByRole('checkbox',{name:'公司官方网站'})).toBeChecked();
 await dialog.getByRole('button',{name:'关闭调研配置'}).click();await page.getByRole('button',{name:'启动公司追踪',exact:true}).first().click();await expect(dialog.getByRole('checkbox',{name:'客户与合作伙伴'})).toBeChecked();await expect(dialog.getByRole('checkbox',{name:'公司官方网站'})).toBeVisible();await expect(dialog.getByRole('checkbox',{name:'公司官方网站'})).not.toBeChecked();
 await companyGroup.getByRole('button',{name:'全选',exact:true}).click();
 await dialog.getByRole('textbox',{name:'其他要求',exact:true}).fill('优先最近一年信息');await expect(dialog.getByLabel('任务 Prompt',{exact:false})).toHaveValue(/优先最近一年信息/);await expect(dialog.getByLabel('任务 Prompt',{exact:false})).not.toBeEditable();await dialog.getByRole('button',{name:'启动',exact:true}).click();
 await expect(page.getByRole('heading',{name:'更新公司档案 · 17 家公司'})).toBeVisible();await page.getByRole('button',{name:'← 返回工作台'}).click();await expect(page.getByRole('tabpanel',{name:'公司档案'}).locator('.industry-company')).toHaveCount(17,{timeout:10000});
 await expect(page.getByRole('tabpanel',{name:'公司档案'}).locator('.company-monogram svg[aria-hidden="true"]')).toHaveCount(17);
 await expect(page.getByRole('tabpanel',{name:'公司档案'}).getByText('处信息冲突')).toHaveCount(0);await page.screenshot({path:'artifacts/industry-library.png',fullPage:true});await expect(page.getByRole('link',{name:'后摩智能'})).toHaveAttribute('href',/feishu.cn\/docx\//);
 await page.getByRole('textbox',{name:'搜索',exact:true}).fill('后摩');await expect(page.getByRole('tabpanel',{name:'公司档案'}).locator('.industry-company')).toHaveCount(1);await page.reload();await expect(page.getByRole('tabpanel',{name:'公司档案'}).locator('.industry-company')).toHaveCount(17);
 await page.getByRole('tab',{name:'历史 AI 任务'}).click();await expect(page.locator('.industry-history article').first()).toContainText('已完成');await page.locator('.industry-history article').first().getByRole('button',{name:'继续会话'}).click();await expect(page.getByRole('heading',{name:'更新公司档案 · 17 家公司'})).toBeVisible();
 const tasks=await(await request.get('/api/tasks')).json();expect(tasks.items[0].status).toBe('ready');
});
test('PRD6834 新增公司重开仍可选，友商只能勾选已入库公司',async({page,request})=>{
  const research={companies:['后摩智能','光羽芯辰'],dimensions:['技术路线'],sources:['全网']};
  const response=await request.post('/api/industry/tasks',{data:research});
  expect(response.status()).toBe(202);
  const task=await response.json();
  await expect.poll(async()=>(await(await request.get('/api/tasks/'+task.id)).json()).task.status).toBe('ready');
  const name='待入库演示公司';
  await page.goto('/?view=library');
  const launch=page.getByRole('button',{name:'启动公司追踪',exact:true}).first();
  await launch.click();
  const researchModal=page.getByRole('dialog',{name:'启动公司追踪',exact:true});
  const companyChoices=researchModal.getByRole('group',{name:'调研公司'});
  await companyChoices.getByRole('textbox',{name:'自定义调研公司'}).fill(name);
  await companyChoices.getByRole('button',{name:'＋ 添加',exact:true}).click();
  await expect(companyChoices.getByRole('checkbox',{name,exact:true})).toBeChecked();
  await researchModal.getByRole('button',{name:'关闭调研配置'}).click();
  await page.reload();
  await launch.click();
  const restored=companyChoices.getByRole('checkbox',{name,exact:true});
  await expect(restored).toBeEnabled();await expect(restored).not.toBeChecked();
  await researchModal.getByRole('button',{name:'关闭调研配置'}).click();
  await page.getByRole('button',{name:/^友商分析\s*\d+$/}).click();
  await page.getByRole('button',{name:'新建友商分析',exact:true}).first().click();
  const analysis=page.getByRole('dialog',{name:'新建友商分析',exact:true});
  const comparison=analysis.getByRole('group',{name:'调研公司'});
  const unavailable=comparison.getByRole('checkbox',{name,exact:true});
  await expect(unavailable).toBeDisabled();
  await expect(comparison.locator('input:checked')).toHaveCount(0);
  await comparison.getByRole('button',{name:'全选',exact:true}).click();
  await expect(unavailable).not.toBeChecked();
  const company='后摩智能', checked=comparison.getByRole('checkbox',{name:company,exact:true});
  await expect(checked).toBeChecked();
  const count=await comparison.locator('input:checked').count();
  try {
    await comparison.getByRole('button',{name:`从可选项移除：${company}`,exact:true}).click();
    await expect(checked).toHaveCount(0);
    await expect(comparison.locator('input:checked')).toHaveCount(count-1);
    await analysis.getByRole('button',{name:'关闭友商分析配置'}).click();
    await page.goto('/?view=analysis');
    await page.getByRole('button',{name:'新建友商分析',exact:true}).first().click();
    await expect(comparison.getByRole('checkbox',{name:'光羽芯辰',exact:true})).toBeEnabled();
    await expect(checked).toHaveCount(0);
    const library=await (await request.get('/api/industry/library')).json();
    expect(library.companies.find(item=>item.name===company)?.url).toMatch(/feishu\.cn\/docx\//);
  } finally {
    await request.post('/api/industry/company-options',{data:{name:company}});
  }
});

test('PRD7466 移除共享选项后新配置不再显示，已有计划仍保留已选项，并可重新添加',async({page,request})=>{
  const company='7466 临时公司', dimension='7466 临时维度', source='全网';
  const launch=page.getByRole('button',{name:'启动公司追踪',exact:true}).first();
  const research=page.getByRole('dialog',{name:'启动公司追踪',exact:true});
  const group=(dialog,name)=>dialog.getByRole('group',{name,exact:true});
  const check=(scope,name)=>scope.getByRole('checkbox',{name,exact:true});
  const remove=(scope,name)=>scope.getByRole('button',{name:`从可选项移除：${name}`,exact:true});
  const add=async(scope,title,value)=>{
    await scope.getByRole('textbox',{name:`自定义${title}`,exact:true}).fill(value);
    await scope.getByRole('button',{name:'＋ 添加',exact:true}).click();
    await expect(check(scope,value)).toBeChecked();
  };
  const close=dialog=>dialog.getByRole('button',{name:'关闭调研配置'}).click();
  const companyGroup=group(research,'调研公司'), dimensionGroup=group(research,'调研维度'), sourceGroup=group(research,'数据源');
  const prior={kind:'daily',available:true,enabled:true,time:'09:00',weekday:5,research:{companies:[company],dimensions:[dimension],sources:[source],requirements:''}};
  let scheduleWrites=0, documentDeletes=0;
  await page.route('**/api/briefings/schedule?kind=daily',route=>{
    if(route.request().method()!=='GET') scheduleWrites++;
    return route.fulfill({json:prior});
  });
  page.on('request',req=>{if(req.method()==='DELETE'&&req.url().includes('/document-deletions/')) documentDeletes++;});
  try {
    await page.goto('/?view=library');await launch.click();
    await expect(check(sourceGroup,source)).toBeChecked();
    await add(companyGroup,'调研公司',company);
    await add(dimensionGroup,'调研维度',dimension);
    for(const [scope,name] of [[companyGroup,company],[dimensionGroup,dimension],[sourceGroup,source]]) {
      await remove(scope,name).click();
      await expect(check(scope,name)).toHaveCount(0);
    }
    await expect(research.getByText(/0 家公司 · \d+ 个维度 · 0 个信源/)).toBeVisible();
    await close(research);
    await page.reload();await launch.click();
    await expect(check(sourceGroup,'企查查')).toBeEnabled();
    for(const [scope,name] of [[companyGroup,company],[dimensionGroup,dimension],[sourceGroup,source]]) await expect(check(scope,name)).toHaveCount(0);
    await expect(research.getByRole('button',{name:'启动',exact:true})).toBeDisabled();
    await close(research);
    await page.getByRole('button',{name:'设置每日追踪',exact:true}).click();
    const schedule=page.getByRole('dialog',{name:'设置每日追踪',exact:true});
    for(const [title,name] of [['调研公司',company],['调研维度',dimension],['数据源',source]]) {
      await expect(check(group(schedule,title),name)).toBeChecked();
      await expect(remove(group(schedule,title),name)).toHaveCount(0);
    }
    await close(schedule);
    expect(scheduleWrites).toBe(0);expect(documentDeletes).toBe(0);
    await launch.click();
    await add(companyGroup,'调研公司',company);
    await add(dimensionGroup,'调研维度',dimension);
    await add(sourceGroup,'数据源',source);
    await close(research);await launch.click();
    await expect(check(companyGroup,company)).not.toBeChecked();
    await expect(check(dimensionGroup,dimension)).toBeChecked();
    await expect(check(sourceGroup,source)).toBeChecked();
  } finally {
    await request.delete('/api/industry/company-options',{data:{name:company}});
    await request.delete('/api/industry/preference-options/dimensions',{data:{name:dimension}});
    await request.post('/api/industry/preference-options/sources',{data:{name:source}});
  }
});

test('空选禁用启动、失败任务保留并可重试',async({page})=>{
 await page.goto('/?view=library');await page.getByRole('button',{name:'启动公司追踪',exact:true}).first().click();const dialog=page.getByRole('dialog');await expect(dialog.getByRole('checkbox',{name:'全网',exact:true})).toBeChecked();await expect(dialog.getByRole('button',{name:'启动',exact:true})).toBeDisabled();
 await dialog.getByRole('textbox',{name:'自定义调研公司'}).fill('失败验收公司');await dialog.getByRole('group',{name:'调研公司'}).getByRole('button',{name:'＋ 添加'}).click();await dialog.getByRole('button',{name:'启动',exact:true}).click();await expect(page.getByRole('button',{name:'重试任务'})).toBeVisible({timeout:10000});await expect(page.getByRole('alert')).toContainText('测试信源不可用');await page.getByRole('button',{name:'重试任务'}).click();await expect(page.getByText(/已完成 ·/)).toBeVisible({timeout:10000});
});
test('窄屏布局无横向溢出，弹窗支持Escape和键盘焦点',async({page})=>{
 await page.setViewportSize({width:390,height:844});await page.goto('/?view=library');await page.getByRole('button',{name:'启动公司追踪',exact:true}).first().click();await expect(page.getByRole('dialog')).toBeVisible();await page.keyboard.press('Escape');await expect(page.getByRole('dialog')).toHaveCount(0);expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});
test('返回工作台后，迟到的详情响应不能重新打开旧会话',async({page,request})=>{
 const list=await(await request.get('/api/tasks')).json();const id=list.items[0].id;
 await page.goto('/?view=library');await page.getByRole('tab',{name:'历史 AI 任务'}).click();
 let release;const gate=new Promise(r=>{release=r;});let observed;const received=new Promise(r=>{observed=r;});let finish;const finished=new Promise(r=>{finish=r;});
 await page.route('**/api/tasks/'+id,async route=>{const response=await route.fetch();observed();await gate;await route.fulfill({response});finish();});
 await page.locator('.industry-history article').filter({hasText:list.items[0].direction}).first().getByRole('button',{name:'继续会话'}).click();await received;
 await page.getByRole('button',{name:'← 返回工作台'}).click();release();await finished;await page.evaluate(()=>new Promise(requestAnimationFrame));await page.unroute('**/api/tasks/'+id);
 await expect(page.getByRole('tab',{name:'历史 AI 任务'})).toHaveAttribute('aria-selected','true');await expect(page.getByRole('button',{name:'← 返回工作台'})).toHaveCount(0);
});
test('索引格式错误准确提示并保留公司，后台轮询不清除错误，刷新成功后清除',async({page,request})=>{
 const before=await(await request.get('/api/industry/library')).json();
 await page.route('**/api/industry/library?refresh=true',route=>route.fulfill({status:502,json:{code:'LIBRARY_INVALID_SCHEMA',error:'公司索引字段格式不正确，请在原会话核对公司链接、维度和日期；本地已同步记录保留'}}));
 await page.clock.install();await page.goto('/?view=library');await expect(page.getByRole('alert')).toContainText('日期');await expect(page.getByRole('alert')).not.toContainText('授权');await expect(page.getByRole('tabpanel',{name:'公司档案'}).locator('.industry-company')).toHaveCount(before.companies.length);
 await page.clock.runFor(4500);await expect(page.getByRole('alert')).toContainText('日期');
 await page.unroute('**/api/industry/library?refresh=true');await page.getByRole('button',{name:'刷新列表'}).click();await expect(page.getByRole('alert')).toHaveCount(0);await expect(page.getByText(/上次同步/)).toBeVisible();await expect(page.getByRole('tabpanel',{name:'公司档案'}).locator('.industry-company')).toHaveCount(before.companies.length);
});
test('FR04 其他资料链接可生成逐字稿、展示文档和原始资料并自动通知',async({page,request})=>{
 await page.goto('/');await page.getByRole('button',{name:'其他资料'}).click();await expect(page.getByRole('heading',{name:'其他资料',exact:true})).toBeVisible();
 await page.getByRole('button',{name:'导入和解析其他资料'}).click();const dialog=page.getByRole('dialog');await expect(dialog.getByRole('heading',{name:'其他资料'})).toBeVisible();
 await expect(dialog.getByLabel('其他资料目录',{exact:false})).toHaveCount(0);await dialog.getByLabel('网络链接').check();await dialog.getByLabel('网络资料链接').fill('https://example.com/interview.mp4');await dialog.getByLabel('其他要求').fill('核对融资日期');
 const count = page.locator('#internal-count');
 await expect(count).toHaveText(/^\d+$/);
 const previousCount = Number(await count.textContent());
 const preview = dialog.getByLabel('任务 Prompt',{exact:false});
 await expect(preview).not.toBeEditable();
 await expect(preview).toHaveValue(/核对融资日期/);
 const generatedPrompt = await preview.inputValue();
 const submission = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/internal-materials');
 await dialog.getByRole('button',{name:'启动'}).click();
 const created = await submission;
 expect(created.status()).toBe(202);
 expect((await created.json()).prompt).toBe(generatedPrompt);
 await expect(page.getByRole('heading',{name:'其他资料解析 · interview.mp4'})).toBeVisible({timeout:10000});
 await expect(count).toHaveText(String(previousCount + 1));
 await page.getByRole('button',{name:'← 返回工作台'}).click();
 const sourceTitle='后摩智能项之初：硅基算力会改变我们的生活吗？',list=page.locator('.industry-company').filter({hasText:sourceTitle});await expect(list).toContainText('已完成',{timeout:10000});await expect(list.locator('h2')).toHaveAttribute('title',sourceTitle);await expect(list.locator('h2')).toHaveCSS('-webkit-line-clamp','2');await expect(list.locator('.material-actions .material-action')).toHaveCount(3);await expect(list.getByRole('link',{name:'逐字稿'})).toHaveAttribute('href',/InternalTranscript/);await expect(list.getByRole('link',{name:'原始资料'})).toHaveAttribute('href',/FixtureSource/);
 await expect(list.locator('.report-delivery').getByText('飞书已发送',{exact:true})).toHaveCount(2);
 await page.screenshot({path:'artifacts/fr04-internal-card.png',fullPage:true});
 await expect(list.getByRole('link',{name:'会议纪要',exact:true})).toHaveAttribute('href',/InternalMinutes/);
 const api=await(await request.get('/api/internal-materials')).json();const task=api.items.find(item=>item.internal.source==='https://example.com/interview.mp4');expect(task.internal.sourceLabel).toBe(sourceTitle);expect(task.publication.sourceTitle).toBe(sourceTitle);expect(task.publication.sourceMaterialUrl).toContain('FixtureSource');expect(task.notification.status).toBe('sent');expect(task.internal.directoryName).toBe('其他资料');
 await page.getByRole('button',{name:'导入和解析其他资料'}).click();await expect(page.getByRole('dialog').getByLabel('其他资料目录',{exact:false})).toHaveCount(0);await page.keyboard.press('Escape');
});



async function shell(page, paths) {
 await page.route('**/picker-shell',route=>route.fulfill({contentType:'text/html; charset=utf-8',body:`<!doctype html><iframe title="测试工作台" style="width:100vw;height:100vh" src="/?embed=dsh&hostOrigin=http%3A%2F%2F127.0.0.1%3A3099"></iframe><script>
 const paths=${JSON.stringify(paths)};const frame=document.querySelector('iframe');
 window.addEventListener('message',e=>{if(e.origin!==location.origin||e.source!==frame.contentWindow||e.data.type!=='industry-research:pick-file')return;
 const input=document.createElement('input');input.type='file';document.body.append(input);const finish=value=>{frame.contentWindow.postMessage({type:'industry-research:file-result',requestId:e.data.requestId,...value},location.origin);input.remove();};
 input.addEventListener('cancel',()=>finish({cancelled:true}));input.addEventListener('change',()=>{const f=input.files[0];finish(f?{path:paths[f.name],size:f.size}:{cancelled:true});});input.click();});
 </script>`}));
 await page.goto('/picker-shell');return page.frameLocator('iframe[title="测试工作台"]');
}
test('PRD1622 历史任务位于公司档案页内，支持键盘切换',async({page})=>{
 await page.goto('/?view=library');await expect(page.locator('.industry-sidebar').getByText('历史 AI 任务')).toHaveCount(0);
 const tabs=page.getByRole('tablist',{name:'公司档案视图'});await tabs.getByRole('tab',{name:'历史 AI 任务'}).click();await expect(page.getByRole('tabpanel')).toHaveAccessibleName('历史 AI 任务');
 await page.keyboard.press('ArrowLeft');await expect(tabs.getByRole('tab',{name:'公司档案'})).toHaveAttribute('aria-selected','true');
});
test('PRD1622 选择原始完整路径、取消保留原选择，启动不复制也不上传字节',async({page,request})=>{
 const dir=mkdtempSync(join(tmpdir(),'prd1622-original-')),path=join(dir,'访谈确认.txt');writeFileSync(path,'original interview bytes');let copies=0;
 page.on('request',r=>{if(r.url().includes('/internal-material-files'))copies++;});
 try {
  const w=await shell(page,{'访谈确认.txt':path});await w.getByRole('button',{name:'其他资料',exact:true}).click();await w.getByRole('button',{name:'导入和解析其他资料'}).click();const d=w.getByRole('dialog');
  await expect(d.getByRole('button',{name:'启动',exact:true})).toBeDisabled();
  const chosen=page.waitForEvent('filechooser');await d.getByRole('button',{name:'选择本地文件'}).click();await(await chosen).setFiles(path);
  await expect(d.getByLabel('本地文件完整路径')).toHaveText(path);await expect(d.getByLabel('任务 Prompt',{exact:false})).toHaveValue(new RegExp('访谈确认'));
  const cancel=page.waitForEvent('filechooser');await d.getByRole('button',{name:'选择本地文件'}).click();await(await cancel).setFiles([]);await expect(d.getByLabel('本地文件完整路径')).toHaveText(path);
  await d.getByRole('button',{name:'启动',exact:true}).click();await expect(w.getByRole('heading',{name:'其他资料解析 · 访谈确认.txt'})).toBeVisible();
  const tasks=await(await request.get('/api/internal-materials')).json();expect(tasks.items.find(t=>t.internal.sourceLabel==='访谈确认.txt').internal.source).toBe(path);expect(copies).toBe(0);expect(readFileSync(path,'utf8')).toBe('original interview bytes');
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('PRD1622 网页无宿主路径桥接时提示，不复制文件，网络来源仍可用',async({page})=>{
 await page.goto('/');await page.getByRole('button',{name:'其他资料',exact:true}).click();await page.getByRole('button',{name:'导入和解析其他资料'}).click();const d=page.getByRole('dialog');
 await d.getByRole('button',{name:'选择本地文件'}).click();await expect(d.getByRole('alert')).toContainText('DSH 桌面版');await expect(d.getByRole('button',{name:'启动',exact:true})).toBeDisabled();
 await d.getByLabel('网络链接').check();await d.getByLabel('网络资料链接').fill('https://example.com/another.mp4');await expect(d.getByRole('button',{name:'启动',exact:true})).toBeEnabled();await d.getByRole('button',{name:'关闭其他资料解析'}).click();
});


test('PRD1957 平台日志显示所选应用与账号校验失败事件',async({page})=>{
 await page.route('**/api/runtime-logs?*',route=>route.fulfill({json:{items:[{seq:1,at:'2026-11-04T09:00:00.000Z',level:'error',event:'feishu.application.validation_failed',details:{targetAppId:'cli_new123',previousAppId:'cli_old123',code:'LARK_STABLE_IDENTITY_REQUIRED'}}]}}));
 await page.goto('/');await page.getByRole('button',{name:'设置',exact:true}).click();await page.getByRole('tab',{name:'平台日志',exact:true}).click();await expect(page.getByRole('heading',{name:'平台日志',exact:true})).toBeVisible();
 await expect(page.getByText('所选应用已保留，账号校验未完成')).toBeVisible();await expect(page.locator('.runtime-log-row')).toContainText('cli_new123');
});

test('进行中的公司优先出卡，已收录链接保留，保存后不重复', async ({page}) => {
  const createdAt = new Date().toISOString();
  const id = '11111111-1111-4111-8111-111111111111';
  const record = name => ({ name, url: 'https://example.feishu.cn/docx/' + (name === '甲公司' ? 'A' : 'B'),
    taskId: id, dimensions:['团队'], added: 1, updatedAt: createdAt });
  let done = false;
  await page.route(/\/api\/industry\/library(\?|$)/, route => route.fulfill({ json: {
    companies: done ? [record('甲公司'),record('乙公司')] : [record('甲公司')], syncedAt: createdAt,
  } }));
  await page.route('**/api/tasks?limit=100', route => route.fulfill({ json: {
    items: [], activeCompanies: done ? [] : ['乙公司','甲公司'].map(name => ({
      name, taskId:id, status:'running', stage:'research', dimensions:['技术路线'], createdAt,
    })),
  } }));
  await page.goto('/?view=library');
  const cards = page.getByRole('tabpanel',{name:'公司档案'}).locator('.industry-company');
  await expect(cards).toHaveCount(2);
  await expect(cards.first()).toContainText('乙公司');
  await expect(cards.first()).toContainText('调研中');
  await expect(cards.first().getByRole('link')).toHaveCount(0);
  await expect(cards.first().getByRole('button',{name:/AI 会话/})).toBeEnabled();
  await expect(cards.last().getByRole('link',{name:'甲公司'})).toBeVisible();
  await expect(cards.locator('.document-delete')).toHaveCount(0);
  await expect(page.locator('.industry-overview > div').first()).toContainText('已收录公司1家');
  await page.getByRole('textbox',{name:'搜索',exact:true}).fill('乙');
  await expect(cards).toHaveCount(1);
  await page.getByRole('textbox',{name:'搜索',exact:true}).fill('');
  done = true;
  await expect(cards.getByText('已收录',{exact:true})).toHaveCount(2, {timeout:12000});
  await expect(cards).toHaveCount(2);
  await expect(cards.getByRole('link',{name:'乙公司'})).toBeVisible();
});

test('历史分页外的友商分析手动继续，原卡片从中断同步到调研中和已完成', async ({page}) => {
  let status = 'interrupted';
  const report = {taskId:'11111111-1111-4111-8111-111111111111', title:'友商分析 · 甲 × 乙',
    companies:['甲','乙'], dimensions:['技术路线'], updatedAt:new Date().toISOString()};
  await page.route('**/api/tasks?limit=100', route => route.fulfill({json:{items:[],cardRevision:status}}));
  await page.route(/\/api\/analysis\/reports(\?|$)/, route => route.fulfill({json:{
    tasks:status === 'ready' ? [] : [{...report,status}],
    reports:status === 'ready' ? [{...report,status,url:'https://example.feishu.cn/docx/Done'}] : [],
  }}));
  await page.goto('/?view=analysis');
  const card = page.locator('.analysis-report');
  await expect(card).toContainText('已中断');
  for (const [next,label] of [['running','调研中'],['ready','已完成']]) {
    status = next;
    await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await expect(card).toContainText(label);
  }
  await expect(card).toHaveCount(1);
  await expect(card.getByRole('link')).toHaveAttribute('href','https://example.feishu.cn/docx/Done');
});

for (const [view,title] of [['library','公司档案'],['analysis','友商分析'],['internal','其他资料']]) {
  test(title+'失败或中断后卡片可手动重试，提交期间禁止重复点击', async ({page}) => {
    const id = '11111111-1111-4111-8111-111111111111', createdAt = new Date().toISOString();
    const task = {id,taskId:id,status:view==='internal'?'failed':'interrupted',title:'示例任务',name:'示例公司',
      createdAt,updatedAt:createdAt,dimensions:['技术路线'],companies:['甲','乙'],publication:{}};
    await page.route('**/api/tasks?limit=100', route=>route.fulfill({json:{items:[],retryableCompanies:[task]}}));
    await page.route(/\/api\/analysis\/reports(\?|$)/,route=>route.fulfill({json:{tasks:[task],reports:[]}}));
    await page.route('**/api/internal-materials*',route=>route.fulfill({json:{items:[
      {...task,internal:{sourceType:'url',sourceLabel:'示例访谈',source:'https://example.com'}}]}}));
    let release;
    const gate = new Promise(resolve=>{release=resolve;});
    await page.route('**/api/tasks/'+id+'/retry',async route=>{
      await gate;
      await route.fulfill({status:409,json:{error:'正在核对'}});
    });
    await page.goto('/?view='+view);
    const card = page.locator('article.industry-company').filter({hasText:/示例/}).first();
    const request = page.waitForRequest('**/api/tasks/'+id+'/retry');
    await card.getByRole('button',{name:'重试',exact:true}).click();
    try {
      expect((await request).postDataJSON()).toEqual({stage:'research'});
      await expect(card.getByRole('button',{name:'提交中…'})).toBeDisabled();
    } finally {release();}
    await expect(card.getByRole('button',{name:'重试',exact:true})).toBeEnabled();
  });
}

test('公司档案卡片隐藏资料不足和信息冲突，保留收录状态和推送记录', async ({page}) => {
  const id = 'aaaa1111-1111-4111-8111-111111111111', updatedAt = new Date().toISOString();
  const url = 'https://example.feishu.cn/docx/CompanyWithGaps';
  const company = {name:'示例公司', taskId:id, url, dimensions:['技术路线'], updatedAt, added:0, conflicts:1};
  const task = {id, status:'ready', direction:'更新公司档案', createdAt:updatedAt, updatedAt,
    publication:{status:'published', partial:true, url, companies:[company]}};
  await page.route('**/api/tasks?limit=100', route => route.fulfill({json:{items:[task]}}));
  await page.route('**/api/industry/library*', route => route.fulfill({json:{companies:[company],syncedAt:updatedAt}}));
  await page.route('**/api/wechat/deliveries', route => route.fulfill({json:[{link:url,feishu:'none',wechat:'sent'}]}));
  await page.goto('/?view=library');
  const card = page.locator('article.industry-company').filter({hasText:'示例公司'});
  await expect(card.getByText('已收录')).toBeVisible();
  await expect(card.getByText('微信已推送')).toBeVisible();
  await expect(card.getByText('飞书 无记录')).toBeVisible();
  await expect(card).not.toContainText('信息冲突');
  await expect(card).not.toContainText('资料不足');
});

test('旧公司档案可分渠道补发，微信在确认前不发送', async ({page}) => {
  const id = '77777777-1111-4111-8111-111111111111', updatedAt = new Date().toISOString();
  const url = 'https://example.feishu.cn/docx/ManualCompany';
  const company = {name:'重试收录公司', taskId:id, url, dimensions:['融资轮次'], updatedAt, added:0, conflicts:0};
  const row = {link:url, feishu:'skipped', feishuTaskId:id, wechat:'skipped', connected:true, version:'generation-1'};
  const requests = [];
  await page.route('**/api/industry/library*', route => route.fulfill({json:{companies:[company],syncedAt:updatedAt}}));
  await page.route('**/api/wechat/deliveries', route => route.fulfill({json:[row]}));
  await page.route('**/api/notifications/feishu-document', route => {
    requests.push(route.request().postDataJSON());
    row.feishu='sent';
    return route.fulfill({json:{ok:true}});
  });
  await page.route('**/api/wechat/review', route => {
    requests.push(route.request().postDataJSON());
    row.wechat='sent';
    return route.fulfill({json:{ok:true}});
  });
  await page.goto('/?view=library');
  const card = page.locator('article.industry-company').filter({hasText:company.name});
  await expect(card.getByText('微信 未推送')).toBeVisible();
  await expect(card.getByText('飞书 未推送')).toBeVisible();
  expect(requests).toEqual([]);
  await card.getByRole('button',{name:'补发飞书'}).click();
  await expect(card.getByText('飞书已推送')).toBeVisible();
  await card.getByRole('button',{name:'补发微信'}).click();
  await expect(card.getByText('未收到，确认补发')).toBeVisible();
  expect(requests).toEqual([{id,url}]);
  await card.getByRole('button',{name:'未收到，确认补发'}).click();
  await expect(card.getByText('飞书已推送，微信已推送')).toBeVisible();
  expect(requests).toEqual([{id,url},{url,version:row.version,action:'resend'}]);
});

test('刷新页面时调研恰好完成，首次任务快照之后显示最新本地卡片，不重复查询飞书', async ({page}) => {
  const createdAt = new Date().toISOString();
  const companies = Array.from({length:17}, (_,i) => ({
    name:'刷新验收公司'+i, url:'https://example.feishu.cn/docx/Company'+i,
    dimensions:['融资'], updatedAt:createdAt, added:1,
  }));
  let finish, completed = false, remoteReads = 0;
  const waiting = new Promise(resolve => { finish = resolve; });
  await page.route(/\/api\/industry\/library(\?|$)/, route => {
    if (new URL(route.request().url()).searchParams.has('refresh')) remoteReads++;
    return route.fulfill({json:{companies:completed ? companies : companies.slice(0,2), syncedAt:createdAt}});
  });
  await page.route('**/api/tasks?limit=100', async route => {
    await waiting;
    return route.fulfill({json:{items:[],activeCompanies:[],cardRevision:'finished'}});
  });
  const initialRefresh = page.waitForResponse(response => response.url().includes('/api/industry/library?refresh=true'));
  await page.goto('/?view=library');
  const cards = page.getByRole('tabpanel',{name:'公司档案'}).locator('.industry-company');
  try {
    await (await initialRefresh).finished();
    completed = true;
  } finally { finish(); }
  await expect(cards).toHaveCount(17);
  expect(remoteReads).toBe(1);
});
