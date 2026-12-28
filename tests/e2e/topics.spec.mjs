import {test,expect} from '@playwright/test';
import { digestDefaultPrompt, reportRequirements } from '../fixtures/prd-9159-prompts.mjs';

test('FR05 专题追踪创建、提示预览、续聊、独立日报与页签隔离',async({page},testInfo)=>{
 const {rootName,folderUrl}=await (await page.request.get('/api/feishu-settings')).json();
 const confirmed=await page.request.put('/api/feishu-settings',{data:{rootName,folderUrl:'https://example.feishu.cn/drive/folder/RootFixture'}});
 expect(confirmed.ok()).toBe(true);
 try{
 await page.goto('/');await page.getByRole('button',{name:'主题追踪',exact:true}).click();
 await expect(page.getByRole('heading',{name:'主题追踪',exact:true})).toBeVisible();
 await page.getByRole('button',{name:'启动主题追踪',exact:true}).click();
 const dialog=page.getByRole('dialog');
 await expect(dialog).toHaveAccessibleName('启动主题追踪');
  await expect(dialog.getByText(/超过 60 分钟未完成标记失败/)).toBeVisible();
 const prompt=dialog.getByLabel('任务 Prompt',{exact:false});
 const question='国产推理芯片的软件生态如何发展？';
 const direction=dialog.getByLabel('调研方向',{exact:true});
 const total=(topic, sources, requirements='无')=>`帮我对【${topic}】在【${sources}】进行调研，并满足【${requirements}】，生成初始总报（每个信息条目带信息来源链接，链接紧随信息条目正文后）。并呈现本次更新摘要。\n${reportRequirements}`;
 await expect(direction).toHaveValue('');
 await expect(prompt).not.toBeEditable();
 await expect(prompt).toHaveValue(total('调研方向','全网'));
 await direction.fill('芯片\n趋势');
 const validation=page.waitForRequest('**/api/topic-validation');
 await dialog.getByRole('button',{name:'启动',exact:true}).click();
 await expect(dialog.getByText(/调研方向请写在一行内/)).toBeVisible();
 expect((await validation).postDataJSON()).toEqual({code:'direction_control'});
 await direction.fill(question);
 await expect(prompt).toHaveValue(total(question,'全网'));
 await expect(dialog.getByText('报告按问题、结论、依据组织。',{exact:false})).toHaveCount(0);
 await dialog.getByLabel('其他要求',{exact:true}).fill('注明证据日期');
 const sourceGroup=dialog.getByRole('group',{name:/^数据源/});
 await expect(sourceGroup).toHaveClass('industry-choices');
 const web=sourceGroup.getByRole('checkbox',{name:'全网',exact:true});
 await expect(web).toBeChecked();
 await expect(sourceGroup.getByRole('checkbox',{checked:true})).toHaveCount(1);
 await expect(sourceGroup.getByRole('checkbox',{name:'企查查',exact:true})).not.toBeChecked();
 await expect(dialog.getByLabel('任务 Prompt',{exact:false})).toHaveValue(/在【全网】进行调研/);
 await sourceGroup.getByRole('button',{name:'全选',exact:true}).click();
 await expect(web).toBeChecked();
 await expect(sourceGroup.getByRole('checkbox',{name:'企查查',exact:true})).toBeChecked();
 await sourceGroup.getByRole('button',{name:'清空',exact:true}).click();
 await expect(sourceGroup.getByRole('checkbox',{checked:true})).toHaveCount(0);
 await expect(prompt).toHaveValue(total(question,'数据源','注明证据日期'));
 await sourceGroup.getByRole('button',{name:'全选',exact:true}).click();
 await sourceGroup.getByLabel('自定义数据源').fill('专题测试信源');await sourceGroup.getByRole('button',{name:'＋ 添加',exact:true}).click();
 await expect(dialog.getByLabel('专题测试信源',{exact:true})).toBeChecked();
 await page.screenshot({path:'artifacts/fr05-topic-modal.png',fullPage:true});
 const startRequest=page.waitForRequest(request=>request.method()==='POST'&&new URL(request.url()).pathname==='/api/topics');
 await dialog.getByRole('button',{name:'启动',exact:true}).click();
 const research=(await startRequest).postDataJSON();
 expect(research).toMatchObject({question,requirements:'注明证据日期'});
 expect(research).not.toHaveProperty('prompt');
 await expect(page.getByRole('button',{name:'← 返回工作台'})).toBeVisible();
 await page.getByRole('button',{name:'← 返回工作台'}).click();
 await expect(page.getByRole('link',{name:'打开初始总报'})).toHaveAttribute('href',/feishu.cn\/docx\//);
 await expect(page.locator('.topic-report-card .task-status')).toHaveText('已完成');
  await expect(page.locator('.topic-report-card').getByText('飞书已推送')).toBeVisible();
  const scheduled=page.getByText('主题日报 · 每天 10:00（北京时间）',{exact:true});
  await expect(scheduled).toBeVisible();
  await testInfo.attach('新专题的默认日报已启用',{body:await scheduled.screenshot(),contentType:'image/png'});
 await page.getByRole('button',{name:'设置日报',exact:true}).click();
 await expect(dialog).toHaveAccessibleName('设置主题追踪日报');
 await expect(dialog.getByLabel('调研方向',{exact:true})).toHaveValue('国产推理芯片的软件生态如何发展？');
 await expect(dialog.getByRole('group',{name:/^数据源/})).toHaveClass('industry-choices');
 await expect(dialog.getByLabel('发送时间（北京时间）')).toHaveValue('10:00');
 const startDay=dialog.getByLabel('开始日期（发送日前几天）');
 const startTime=dialog.getByLabel('开始时间',{exact:true});
 const endDay=dialog.getByLabel('结束日期（发送日前几天）');
 const endTime=dialog.getByLabel('结束时间',{exact:true});
 await expect(startDay).toHaveValue('1');
 await expect(startTime).toHaveValue('00:00');
 await expect(endDay).toHaveValue('0');
 await expect(endTime).toHaveValue('00:00');
 const daily=range=>`帮我在【${range}】对【${question}】在【${research.sources.join('、')}】进行调研，并满足【注明证据日期】，生成调研报告（每个信息条目带信息来源链接，链接紧随信息条目正文后）。保存日报飞书文档到日报的【存储位置】。\n${reportRequirements}`;
 await expect(prompt).toHaveValue(daily('发送日前 1 天 00:00 至 发送当天 00:00（北京时间，结束时间不含）'));
 await startDay.fill('3');
 await startTime.fill('18:30');
 await endTime.fill('08:45');
 const changed=daily('发送日前 3 天 18:30 至 发送当天 08:45（北京时间，结束时间不含）');
 await expect(prompt).toHaveValue(changed);
 await dialog.getByLabel('发送时间（北京时间）').fill('10:30');await expect(dialog.getByLabel('启用此定时任务')).toHaveCount(0);
 await page.screenshot({path:'artifacts/fr05-topic-daily-modal.png',fullPage:true});
 const dailyRequest=page.waitForRequest(request=>request.method()==='PUT'&&new URL(request.url()).pathname.endsWith('/schedule'));
 await dialog.getByRole('button',{name:'完成',exact:true}).click();await expect(dialog).toHaveCount(0);
 const dailySettings=(await dailyRequest).postDataJSON();
 expect(dailySettings.range).toEqual({startDaysAgo:3,startTime:'18:30',endDaysAgo:0,endTime:'08:45'});
 expect(dailySettings.research).not.toHaveProperty('prompt');
 await expect(page.getByText('主题日报 · 每天 10:30（北京时间）')).toBeVisible();
 await page.getByRole('button',{name:'设置日报',exact:true}).click();
 await expect(prompt).toHaveValue(changed);
 await dialog.getByRole('button',{name:'关闭主题配置'}).click();
 await page.route(/\/api\/topics\/[^/]+\/schedule$/,async route=>{
  if(route.request().method()!=='GET')return route.continue();
  const response=await route.fetch(),plan=await response.json();
  await route.fulfill({response,json:{...plan,research:{...plan.research,prompt:'自定义补充：关注算力成本。报告按照【调研问题】【调研结论】【调研依据】组织，每条依据紧跟来源链接和日期。'}}});
 });
 await page.getByRole('button',{name:'设置日报',exact:true}).click();await expect(dialog.getByLabel('发送时间（北京时间）')).toHaveValue('10:30');
 await expect(startDay).toHaveValue('3');
 await expect(startTime).toHaveValue('18:30');
 await expect(endTime).toHaveValue('08:45');
 await expect(prompt).not.toBeEditable();
 await expect(prompt).toHaveValue(changed);
 await dialog.getByRole('button',{name:'关闭主题配置'}).click();
 await page.getByRole('button',{name:'公司追踪',exact:true}).click();
 await page.getByRole('button',{name:'历史日报',exact:true}).click();await expect(page.locator('.topic-card')).toHaveCount(0);
 await page.getByRole('button',{name:'主题追踪',exact:true}).click();await expect(page.locator('.topic-report-card')).toHaveCount(1);
 await page.getByRole('button',{name:'← 返回主题列表'}).click();await expect(page.locator('.topic-card')).toHaveCount(1);
 await page.getByRole('button',{name:/^查看主题：/}).click();await expect(page.getByRole('heading',{name:'主题初始总报',exact:true})).toBeVisible();
 await page.screenshot({path:'artifacts/fr05-topic-library.png',fullPage:true});
 await page.getByRole('button',{name:'AI 会话详情',exact:false}).click();await expect(page.getByRole('button',{name:'← 返回工作台'})).toBeVisible();
 }finally{
   await page.request.put('/api/feishu-settings',{data:{rootName,folderUrl}});
 }
});

test('PRD7974 专题日报未确认启用时保留已提交的调研并提示手动开启',async({page},testInfo)=>{
  const topicId='79740000-0000-4000-8000-000000000001',question='专题日报服务暂不可用';
  const topic={topicId,question,sources:['全网'],requirements:''};
  const custom='优先给出模型发布的可信原文链接。';
  const task={id:'79740000-0000-4000-8000-000000000002',topic:{...topic,requirements:custom},status:'queued',publication:{status:'pending'}};
  let submitted=false;
  await page.route(/\/api\/topics(?:\?.*)?$/,async route=>{
    if(route.request().method()==='POST'){
      expect(route.request().headers()['x-start-topic-daily']).toBe('true');
      expect(route.request().postDataJSON()).toMatchObject({requirements:custom});
      expect(route.request().postDataJSON()).not.toHaveProperty('prompt');
      submitted=true;
      return route.fulfill({status:202,json:{...task,autoDaily:{status:'unconfirmed',time:'10:00'}}});
    }
    return route.fulfill({json:{items:submitted?[{...task,totalReport:task,dailyReports:[],schedule:{enabled:false}}]:[]}});
  });
  await page.route('**/api/topics/'+topicId+'/schedule',route=>route.fulfill({json:{time:'10:00',enabled:false,available:true}}));
  await page.goto('/');await page.getByRole('button',{name:'主题追踪',exact:true}).click();
  await page.getByRole('button',{name:'启动主题追踪',exact:true}).click();
  const dialog=page.getByRole('dialog');
  await dialog.getByLabel('调研方向',{exact:true}).fill(question);
  const prompt=dialog.getByLabel('任务 Prompt',{exact:false});
  await dialog.getByLabel('其他要求',{exact:true}).fill(custom);
  await expect(prompt).toHaveValue(new RegExp(custom.replace('。','')));
  await dialog.getByRole('button',{name:'启动',exact:true}).click();
  const notice=page.getByRole('alert').filter({hasText:'调研已提交，未能确认启用主题日报'});
  await expect(notice).toBeVisible();
  await expect(page.getByText('主题日报 · 每天 10:00（北京时间）',{exact:true})).toHaveCount(0);
  await expect(page.getByRole('heading',{name:'主题初始总报',exact:true})).toBeVisible();
  await testInfo.attach('总报已提交但日报未确认启用',{body:await notice.screenshot(),contentType:'image/png'});
  await page.getByRole('button',{name:'设置日报',exact:true}).click();
  await expect(dialog.getByLabel('发送时间（北京时间）')).toHaveValue('10:00');
  await expect(prompt).not.toBeEditable();
});

test('PRD6834 完成保存并离开，关闭每日追踪只停止已启用的计划', async ({page}) => {
  const topicId='68340000-0000-4000-8000-000000000001',question='专题每日追踪保留测试';
  const topic={topicId,question,sources:['企业官网'],requirements:'优先核对一手证据',workflowVersion:468};
  const total={id:'stop-total',topic,status:'ready',publication:{status:'published',url:'https://example.feishu.cn/docx/StopTotal'}};
  const ready={id:'stop-ready',topic:{...topic,window:{display:'上一期日报'}},status:'ready',publication:{status:'published',url:'https://example.feishu.cn/docx/StopDaily'}};
  const running={id:'stop-running',topic:{...topic,window:{display:'执行中的日报'}},status:'running',publication:{status:'pending'}};
  const schedulePath='/api/topics/'+topicId+'/schedule';
  const scope=(await (await page.request.get('/api/config')).json()).topicScope;
  const getPlan=async()=>{
    const response=await page.request.get(schedulePath);
    await expect(response).toBeOK();
    return response.json();
  };
  await page.route(/\/api\/topics(?:\?.*)?$/,async route=>route.fulfill({json:{items:[{...total,totalReport:total,dailyReports:[running,ready],
    topicPath:{rootName:'专题追踪',folderName:question},schedule:await getPlan()}]}}));
  let stops=0;
  await page.route(url=>url.pathname===schedulePath,async route=>{
    if (route.request().method()!=='DELETE') return route.continue();
    expect(new URL(route.request().url()).searchParams.get('scope')).toBe(scope);
    expect(route.request().postData()).toBeNull();
    if (++stops===1) return route.fulfill({status:503,json:{error:'关闭每日追踪失败，请重试'}});
    await route.continue();
  });

  await page.goto('/');
  const tab=page.getByRole('button',{name:'主题追踪',exact:true});
  await tab.click();
  const card=page.getByRole('button',{name:'查看主题：'+question,exact:true});
  await card.click();
  const settings=page.getByRole('button',{name:'设置日报',exact:true});
  const dialog=page.getByRole('dialog',{name:'设置主题追踪日报'});
  const stop=dialog.getByRole('button',{name:'关闭每日追踪',exact:true});
  const complete=dialog.getByRole('button',{name:'完成',exact:true});
  const time=dialog.getByLabel('发送时间（北京时间）');
  const requirements=dialog.getByLabel('其他要求',{exact:true});
  const start=dialog.getByLabel('开始时间',{exact:true});
  const source=dialog.getByRole('checkbox',{name:'企业官网',exact:true});
  const web=dialog.getByRole('checkbox',{name:'全网',exact:true});
  const prompt=dialog.getByLabel('任务 Prompt',{exact:false});
  await settings.click();
  await expect(complete).toBeEnabled();
  await expect(stop).toHaveCount(0);
  await expect(time).toHaveValue('10:00');
  await expect(start).toHaveValue('00:00');
  await expect(source).toBeChecked();
  await expect(web).not.toBeChecked();
  await time.fill('10:25');
  await start.fill('15:30');
  await expect(prompt).not.toBeEditable();
  await expect(prompt).toHaveValue(/发送日前 1 天 15:30/);
  await complete.click();
  await expect(dialog).toHaveCount(0);
  const scheduleLabel=page.getByText('主题日报 · 每天 10:25（北京时间）',{exact:true});
  await expect(scheduleLabel).toBeVisible();
  const saved=await getPlan();
  expect(saved).toMatchObject({enabled:true,time:'10:25',range:{startTime:'15:30'},research:{sources:['企业官网'],requirements:topic.requirements}});
  expect(stops).toBe(0);

  const stale=await page.request.delete(schedulePath,{params:{scope:scope+':other-account'}});
  expect(stale.status()).toBe(409);
  await settings.click();
  await expect(stop).toBeEnabled();
  await dialog.getByLabel('调研方向',{exact:true}).fill(''); // Invalid for a save; stop must still work.
  await time.fill('21:15');
  await requirements.fill('这不是已保存的要求');
  await web.check();
  await stop.click();
  await expect(dialog.getByRole('alert')).toHaveText('关闭每日追踪失败，请重试');
  await expect(time).toHaveValue('21:15');
  expect((await getPlan()).enabled).toBe(true);
  await stop.click();
  await expect(dialog).toHaveCount(0);
  await expect(scheduleLabel).toHaveCount(0);
  await expect(page.getByRole('link',{name:'打开初始总报',exact:false})).toHaveAttribute('href',total.publication.url);
  await expect(page.getByRole('link',{name:'打开主题日报',exact:false})).toHaveAttribute('href',ready.publication.url);
  await expect(page.locator('#task-card-stop-running-daily .task-status')).toHaveText('调研中');
  const stopped=await getPlan();
  expect(stopped).toMatchObject({enabled:false,nextRunAt:null,time:saved.time,range:saved.range,research:saved.research});
  expect(stopped.record).toBeUndefined();

  await page.reload();
  await tab.click();
  await card.click();
  await settings.click();
  await expect(complete).toBeEnabled();
  await expect(stop).toHaveCount(0);
  await expect(time).toHaveValue(saved.time);
  await expect(start).toHaveValue(saved.range.startTime);
  await expect(requirements).toHaveValue(saved.research.requirements);
  await expect(source).toBeChecked();
  await expect(web).not.toBeChecked();
  await expect(prompt).toHaveValue(/发送日前 1 天 15:30/);
  expect(saved.research).not.toHaveProperty('prompt');
  expect(stops).toBe(2);
});

test('PRD6497 空列表和创建配置使用主题追踪名称', async ({page}) => {
  await page.route(/\/api\/topics(?:\?.*)?$/, route => route.fulfill({json:{items:[],syncedAt:new Date().toISOString()}}));
  await page.goto('/');
  await expect(page.getByRole('heading',{name:'暂无追踪主题',exact:true})).toBeVisible();
  await expect(page.getByText('启动主题追踪后，可在这里查看每个主题的初始总报与日报。',{exact:true})).toBeVisible();
  const storage = page.locator('.storage-row');
  await expect(storage).toContainText('存储位置');
  await expect(storage).toContainText('飞书云盘 / 信息追踪平台 / 主题追踪');
  await page.getByRole('button',{name:'启动主题追踪',exact:true}).click();
  const dialog = page.getByRole('dialog',{name:'启动主题追踪',exact:true});
  await expect(dialog.getByLabel('调研方向',{exact:true})).toBeVisible();
  await expect(dialog.getByLabel('任务 Prompt',{exact:false})).toHaveValue(/生成初始总报/);
});

test('PRD6497 专题详情显示新旧目录实况，缺少证据时不猜测', async ({page}) => {
  const rootUrl = 'https://example.feishu.cn/drive/folder/CustomRoot';
  const fixtures = [
    ['新专题', {rootName:'专题追踪',folderName:'真实新目录'}],
    ['旧专题', {rootName:'专题调研',folderName:'真实旧目录'}],
    ['历史平铺报告', {rootName:'专题调研库'}],
    ['位置未知的报告', undefined],
  ];
  const items = fixtures.map(([question,topicPath],index) => {
    const id = `64970000-0000-4000-8000-00000000000${index}`;
    const totalReport = {id,topic:{topicId:id,question},status:'ready',publication:{status:'published',url:'https://example.feishu.cn/docx/Report'+index}};
    return {...totalReport,totalReport,dailyReports:[],topicPath};
  });
  await page.route('**/api/config', async route => {
    const response = await route.fetch(), config = await response.json();
    await route.fulfill({response,json:{...config,feishuRoot:{rootName:'未使用的根目录名',folderUrl:rootUrl}}});
  });
  await page.route(/\/api\/topics(?:\?.*)?$/, route => route.fulfill({json:{items,syncedAt:new Date().toISOString()}}));
  await page.route('**/api/topics/'+items[1].topic.topicId+'/schedule', route => route.fulfill({json:{available:true,time:'09:00'}}));
  const legacyPrompt = '保留原文档，在原位置更新测试用的历史平铺专题。';
  await page.route('**/api/topics/'+items[2].topic.topicId+'/schedule', route => route.fulfill({json:{available:true,time:'09:00',
    research:{question:items[2].topic.question,sources:['示例来源'],requirements:'',prompt:legacyPrompt},storage:{rootName:'专题调研库',flat:true}}}));
  await page.goto('/');
  const storage = page.locator('.storage-row');
  await expect(storage).toContainText('存储位置');
  await expect(storage).toContainText('飞书云盘 / 指定文件夹 / 主题追踪');
  await expect(storage.getByRole('link',{name:'指定文件夹'})).toHaveAttribute('href',rootUrl);
  await expect(storage).toContainText('修改存储位置');
  for (const [index,[question,topicPath]] of fixtures.entries()) {
    await page.getByRole('button',{name:'查看主题：'+question,exact:true}).click();
    await expect(storage.locator('strong')).toHaveText(topicPath
      ? ['飞书云盘','指定文件夹',topicPath.rootName,topicPath.folderName].filter(Boolean).join(' / ')
      : '存储位置待确认');
    await expect(page.getByRole('link',{name:'打开初始总报'})).toHaveAttribute('href',items[index].totalReport.publication.url);
    await expect(page.getByText(/存储位置：.*\/ 日报/)).toHaveCount(0);
    if (index === 1 || index === 2) {
      await page.getByRole('button',{name:'设置日报',exact:true}).click();
      const dialog = page.getByRole('dialog',{name:'设置主题追踪日报',exact:true});
      const preview = dialog.getByLabel('任务 Prompt',{exact:false});
      await expect(preview).not.toHaveValue(/总报|合并规则/);
      await expect(preview).not.toBeEditable();
      await dialog.getByRole('button',{name:'关闭主题配置'}).click();
    }
    await page.getByRole('button',{name:'← 返回主题列表'}).click();
  }
  await page.getByRole('button',{name:'启动主题追踪',exact:true}).click();
  const dialog = page.getByRole('dialog',{name:'启动主题追踪',exact:true});
  const direction = dialog.getByLabel('调研方向',{exact:true});
  const prompt = dialog.getByLabel('任务 Prompt',{exact:false});
  await direction.fill('旧专题');
  await expect(prompt).toHaveValue(/生成初始总报/);
  await direction.fill('不同的新专题');
  await expect(prompt).toHaveValue(/生成初始总报/);
});

test('PRD468 专题列表进入详情，分别展示总报与全部日期日报，刷新不丢失层级',async({page})=>{
 const topicId='99999999-9999-4999-8999-999999999999',question='AI 推理产业发展';
 const report=(id,name,url,daily)=>({id,direction:name,status:'ready',nativeSessionId:'session-'+id,createdAt:'2026-11-15T01:00:00Z',topic:{topicId,question,workflowVersion:468,...(daily?{window:{start:name,end:name,display:name}}:{})},publication:{status:'published',url}});
 const total=report('total','总报','https://example.feishu.cn/docx/Total'),daily1=report('day1','2026-11-13','https://example.feishu.cn/docx/Day1',true),daily2=report('day2','2026-11-14','https://example.feishu.cn/docx/Day2',true);
 daily1.publication.partial=true;
 daily2.publication.noUpdates=true;
 await page.route(/\/api\/industry\/library(?:\?.*)?$/,route=>route.fulfill({json:{companies:[]}}));
 let reads=0;await page.route(/\/api\/topics(?:\?.*)?$/,route=>{reads++;return route.fulfill({json:{items:[{...total,totalReport:total,dailyReports:[daily2,daily1],schedule:{enabled:false}}],syncedAt:new Date().toISOString()}});});
 await page.goto('/');await page.getByRole('button',{name:'主题追踪',exact:true}).click();
 await expect(page.locator('.topic-card')).toHaveCount(1);await expect(page.locator('.topic-report-card')).toHaveCount(0);
 const storage=await page.locator('.storage-overview').boundingBox(),location=await page.locator('.storage-row').boundingBox();
 expect(location.x-storage.x).toBeGreaterThan(20);expect(storage.height).toBeLessThan(130);
 await page.screenshot({path:'artifacts/prd497-topic-list.png',fullPage:true});
 // Click the card padding, away from its title and footer.
 await page.getByRole('button',{name:'查看主题：'+question,exact:true}).click({position:{x:8,y:8}});await expect(page.getByRole('heading',{name:question,exact:true})).toBeVisible();
 await expect(page.getByRole('link',{name:'打开初始总报',exact:false})).toHaveAttribute('href',total.publication.url);
 await expect(page.getByRole('link',{name:'打开主题日报',exact:false})).toHaveCount(2);await expect(page.locator('.topic-report-card')).toHaveCount(3);
 await expect(page.locator('.topic-report-card').getByText('部分资料缺失，详见报告')).toHaveCount(0);
 await expect(page.locator('.topic-report-card').getByText('本日无更新')).toBeVisible();
 await expect(page.getByText('2026-11-13',{exact:true})).toBeVisible();await expect(page.getByText('2026-11-14',{exact:true})).toBeVisible();
 const before=reads;await page.getByRole('button',{name:'刷新',exact:true}).click();await expect.poll(()=>reads).toBeGreaterThan(before);await expect(page.getByRole('heading',{name:question,exact:true})).toBeVisible();
 await page.screenshot({path:'artifacts/prd468-topic-detail.png',fullPage:true});
 await page.getByRole('button',{name:'← 返回主题列表'}).click();await expect(page.locator('.topic-card')).toHaveCount(1);
 const card=page.getByRole('button',{name:'查看主题：'+question,exact:true});await card.focus();await page.keyboard.press('Enter');await expect(page.getByRole('heading',{name:question,exact:true})).toBeVisible();
 await page.getByRole('button',{name:'← 返回主题列表'}).click();
 await page.setViewportSize({width:390,height:844});
 await expect(page.locator('.storage-overview')).toBeVisible();
 expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
 const mobileStorage=await page.locator('.storage-overview').boundingBox(),mobileText=await page.locator('.storage-row').boundingBox();expect(mobileText.x-mobileStorage.x).toBeGreaterThan(18);
 await page.screenshot({path:'artifacts/prd497-topic-mobile.png',fullPage:true});
 await card.focus();await page.keyboard.press('Space');await expect(page.getByRole('heading',{name:question,exact:true})).toBeVisible();
});

test('专题卡片直达总报和最近发布的日报，打开报告仍停留在专题列表', async ({page, context}) => {
 const topic = {topicId:'88888888-8888-4888-8888-888888888888',question:'推理芯片进展',workflowVersion:468};
 const totalUrl = 'https://example.feishu.cn/docx/TopicTotal';
 const dailyUrl = 'https://example.feishu.cn/docx/LatestDaily';
 const card = {
  id:'topic-report-links',topic,status:'ready',
  totalReport:{publication:{status:'published',url:totalUrl}},
  dailyReports:[
   {status:'running',publication:{status:'publishing',url:'https://example.feishu.cn/docx/Unfinished'}},
   {status:'ready',publication:{status:'published',url:dailyUrl}},
   {status:'ready',publication:{status:'published',url:'https://example.feishu.cn/docx/OlderDaily'}},
  ],
 };
 const empty = {id:'no-reports-yet',topic:{...topic,topicId:'77777777-7777-4777-8777-777777777777',question:'尚未生成报告的专题'},status:'queued',dailyReports:[]};
 await page.route(/\/api\/topics(?:\?.*)?$/,route=>route.fulfill({json:{items:[card,empty]}}));
 await context.route('https://example.feishu.cn/docx/*',route=>route.fulfill({body:'报告验收'}));
 await page.goto('/');
 await page.getByRole('button',{name:'主题追踪',exact:true}).click();
 const badge = page.getByRole('button',{name:'查看主题：'+topic.question,exact:true}).locator('.company-monogram');
 await expect(badge).toHaveText('');
 await expect(badge.locator('svg[aria-hidden="true"]')).toBeVisible();
 for(const [label,url] of [['打开初始总报',totalUrl],['打开最新日报',dailyUrl]]){
  const link = page.getByRole('link',{name:topic.question+' · '+label,exact:true});
  const [report] = await Promise.all([page.waitForEvent('popup'),link.click()]);
  await expect(report).toHaveURL(url);
  await expect(page.getByRole('heading',{level:1,name:'主题追踪',exact:true})).toBeVisible();
  await report.close();
 }
 const emptyCard = page.locator('.topic-card-wrap').filter({hasText:empty.topic.question});
 await expect(emptyCard.getByRole('link')).toHaveCount(0);
 await expect(emptyCard.getByText('暂无日报',{exact:true})).toBeVisible();
});

test('PRD10673 当日 AI 会话只打开本期本地任务，日报仍打开最新已发布文档', async ({page}) => {
  const digestDate = '2026-12-16', url = 'https://example.feishu.cn/docx/Yesterday';
  const today = { id:'12400000-0000-4000-8000-000000000001', direction:'今天的追踪', createdAt:'2026-12-15T16:30:00Z', status:'running',
    scheduled:{scheduledFor:'2026-12-15T16:30:00Z'}, topic:{window:{reportDate:'2026-12-15'}} };
  const yesterday = { id:'12400000-0000-4000-8000-000000000002', status:'ready',
    topic:{window:{reportDate:'2026-12-15'}}, publication:{status:'published',url} };
  const remote = {...today,id:'cloud-summary',remoteOnly:true};
  const items = [['当天追踪',[remote,today,yesterday]],['历史追踪',[remote,yesterday]]].map(([question,dailyReports],index) => ({
    id:'entry-'+index,topic:{topicId:'topic-'+index,question},status:'ready',dailyReports,
  }));
  await page.route(/\/api\/topics(?:\?.*)?$/,route=>route.fulfill({json:{items,digestDate}}));
  await page.route('**/api/tasks/'+today.id,route=>route.fulfill({json:{task:today}}));
  await page.goto('/?view=topic');
  await expect(page.getByRole('link',{name:'当天追踪 · 打开最新日报'})).toHaveAttribute('href',url);
  await expect(page.getByRole('button',{name:/当日 AI 会话/})).toHaveCount(1);
  const chat = page.getByRole('button',{name:'当天追踪 · 当日 AI 会话'});
  await page.setViewportSize({width:375,height:812});
  await expect(chat).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await chat.click();
  await expect(page).toHaveURL(new RegExp('#'+today.id+'$'));
  await expect(page.getByRole('heading',{name:today.direction})).toBeVisible();
});

test('PRD10559 卡片设置日报只修改所选主题，保存和停用后保留列表搜索', async ({page}, testInfo) => {
  const first = {topicId:'11111111-2222-4333-8444-000000000001',question:'推理芯片进展',sources:['全网']};
  const second = {...first,topicId:'11111111-2222-4333-8444-000000000002',question:'模型发布时间'};
  const schedule = '/api/topics/'+second.topicId+'/schedule';
  let plan = {available:true,enabled:false,time:'10:00'};
  const methods = [];
  let finishReload;
  const pendingReload = new Promise(resolve => {finishReload=resolve;});
  await page.route(/\/api\/topics(?:\?.*)?$/,async route=>{
    const snapshot=plan;
    if(snapshot.enabled) await pendingReload;
    await route.fulfill({json:{items:[
    {id:'first',topic:first,status:'ready',dailyReports:[{publication:{status:'published',url:'https://example.feishu.cn/docx/Daily'}}],
      totalReport:{publication:{url:'https://example.feishu.cn/docx/Total'}},schedule:{enabled:true,time:'09:00'}},
    {id:'second',topic:second,status:'queued',dailyReports:[],schedule:snapshot},
    ]}});
  });
  await page.route(url=>url.pathname===schedule,route=>{
    const request=route.request(), method=request.method();
    methods.push(method);
    if(method==='PUT') plan={...plan,...request.postDataJSON()};
    if(method==='DELETE') plan={...plan,enabled:false};
    return route.fulfill({json:plan});
  });
  await page.goto('/');
  await page.getByRole('button',{name:'主题追踪',exact:true}).click();
  const settings=page.getByRole('button',{name:'设置日报：'+second.question,exact:true});
  const search=page.getByRole('textbox',{name:'搜索主题'});
  const dialog=page.getByRole('dialog',{name:'设置主题追踪日报'});
  const sendTime=dialog.getByLabel('发送时间（北京时间）');
  const card=page.locator('.topic-card-wrap').filter({has:settings});
  await expect(settings).toBeVisible();
  await expect(settings).toHaveCSS('color','rgb(255, 255, 255)');
  const primary = await page.getByRole('button',{name:'启动主题追踪',exact:true}).evaluate(button => getComputedStyle(button).backgroundColor);
  await expect(settings).toHaveCSS('background-color',primary);
  await expect(page.getByRole('button',{name:'联系我们',exact:true})).toHaveCSS('background-color',primary);
  await testInfo.attach('主题列表日报设置',{body:await page.locator('.industry-cards').filter({has:settings}).screenshot(),contentType:'image/png'});
  await search.fill('模型');
  await settings.click();
  await expect(dialog.getByLabel('调研方向',{exact:true})).toHaveValue(second.question);
  await expect(sendTime).toBeEnabled();
  await sendTime.fill('11:35');
  await dialog.getByRole('button',{name:'完成',exact:true}).click();
  await expect(card).toContainText('每天 11:35');
  finishReload();
  await expect(search).toHaveValue('模型');
  expect(plan.research.question).toBe(second.question);
  await settings.click();
  await expect(sendTime).toHaveValue('11:35');
  await dialog.getByRole('button',{name:'关闭每日追踪',exact:true}).click();
  await expect(dialog).toHaveCount(0);
  await expect(card).not.toContainText('每天 11:35');
  await expect(search).toHaveValue('模型');
  expect(methods).toEqual(['GET','PUT','GET','DELETE']);
  await search.clear();
  await expect(page.getByText('主题日报 · 每天 09:00（北京时间）',{exact:true})).toBeVisible();
  await page.setViewportSize({width:375,height:812});
  await expect(settings).toBeVisible();
  await testInfo.attach('窄屏主题卡片',{body:await card.screenshot(),contentType:'image/png'});
  await settings.focus();
  await page.keyboard.press('Enter');
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(settings).toBeFocused();
});

test('PRD 6004 专题列表置顶显示已完成的日报汇总并打开飞书文档', async ({page, context}) => {
  const url = 'https://example.feishu.cn/docx/TopicDigest';
  const date = '2026-11-26';
  const topic = { topicId:'77777777-7777-4777-8777-777777777777', question:'测试专题', workflowVersion:468 };
  let digest = null;
  await page.route(/\/api\/topics(?:\?.*)?$/, route => route.fulfill({ json: {
    items: [{ id:'digest-topic', topic, status:'ready', dailyReports:[] }], digest, digestDate:date,
    digestPrompt:digestDefaultPrompt, digestRetryable:false, syncedAt:new Date().toISOString(),
  } }));
  await context.route(url, route => route.fulfill({ body:'汇总日报验收' }));
  await page.goto('/');
  await page.getByRole('button', { name:'主题追踪', exact:true }).click();
  await expect(page.getByText('全部主题日报生成后，汇总会显示在这里。')).toBeVisible();
  const link = page.getByRole('link', { name:'打开最新日报汇总' });
  await expect(link).toHaveCount(0);
  const card = page.locator('.topic-digest-card');
  const settings = card.getByRole('button', {name:'设置汇总 Prompt',exact:true});
  await expect(settings).toBeEnabled();
  await expect(card.getByRole('status')).toContainText('未生成');
  digest = { date, url };
  await page.getByRole('button', { name:'刷新', exact:true }).click();
  await expect(link).toHaveAttribute('href', url);
  await expect(link.getByText(date, { exact:true })).toBeVisible();
  await expect(card.getByRole('status')).toContainText('已完成');
  await expect(settings).toBeEnabled();
  await expect(page.getByRole('button', {name:'日报一键重试',exact:true})).toBeDisabled();
  const [report] = await Promise.all([page.waitForEvent('popup'), link.click()]);
  await expect(report).toHaveURL(url);
  await report.close();
  await expect(page.getByRole('heading', { level:1, name:'主题追踪', exact:true })).toBeVisible();
  await page.getByRole('button', { name:'查看主题：测试专题' }).click();
  await expect(link).toHaveCount(0);
  await page.getByRole('button', { name:'← 返回主题列表' }).click();
  await expect(link).toBeVisible();
});

test('PRD9279 保存汇总其他要求并预览，兼容旧配置与现有任务', async ({page}) => {
  const scope = (await (await page.request.get('/api/config')).json()).topicScope;
  const response = await page.request.get('/api/topics');
  await expect(response).toBeOK();
  const initial = await response.json();
  expect(initial.digestPrompt).toBe(digestDefaultPrompt);
  expect(initial.digestRetryable).toEqual(expect.any(Boolean));
  const date = '2026-01-02', taskId = '62640000-0000-4000-8000-000000000001';
  const taskPrompt = '已经排队的汇总任务使用自己的原 Prompt。';
  const requirements = '在飞书通知中突出共性趋势。';
  const prompt = digestDefaultPrompt + '\n\n【其他要求】\n' + requirements;
  const legacyPrompt = '保留升级前用户编辑的完整汇总 Prompt。';
  let configured = {prompt:legacyPrompt, requirements:null}, saved = 0;
  const mutations = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/topics') && request.method() !== 'GET') mutations.push([request.method(), path]);
  });
  await page.route(/\/api\/topics(?:\?.*)?$/, route => route.fulfill({json:{
    items:[], digestDate:date, digestPrompt:configured.prompt, digestRequirements:configured.requirements, digestRetryable:false,
    digestGeneration:{date,status:'queued',taskId,prompt:taskPrompt}, syncedAt:new Date().toISOString(),
  }}));
  await page.route('**/api/topics/digest/settings', route => {
    expect(route.request().method()).toBe('PUT');
    const expected = saved < 2 ? requirements : '';
    expect(route.request().postDataJSON()).toEqual({scope,requirements:expected});
    saved++;
    if (saved === 1) return route.fulfill({status:503,json:{error:'暂时无法保存汇总配置'}});
    configured = {prompt:expected ? prompt : digestDefaultPrompt, requirements:expected};
    return route.fulfill({json:configured});
  });
  await page.goto('/');
  const tab = page.getByRole('button', {name:'主题追踪',exact:true});
  await tab.click();
  const card = page.locator('.topic-digest-card');
  const settings = card.getByRole('button', {name:'设置汇总 Prompt',exact:true});
  const dialog = page.getByRole('dialog', {name:'设置汇总 Prompt'});
  const preview = dialog.getByRole('textbox', {name:'汇总 Prompt 预览',exact:true});
  const extra = dialog.getByRole('textbox', {name:'其他要求',exact:true});
  const save = dialog.getByRole('button', {name:'保存',exact:true});
  await expect(card.locator('.topic-digest-status')).toContainText('排队中');
  await settings.click();
  await expect(extra).toBeFocused();
  await expect(preview).not.toBeEditable();
  await expect(dialog.getByRole('button', {name:'恢复默认',exact:true})).toHaveCount(0);
  await expect(extra).toHaveValue('');
  await expect(save).toBeEnabled();
  await expect(preview).toHaveValue(digestDefaultPrompt);
  await expect(dialog.getByRole('button', {name:'启动',exact:true})).toHaveCount(0);
  await extra.fill('不保存此草稿');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(settings).toBeFocused();
  expect(mutations).toEqual([]);
  await settings.click();
  await expect(preview).toHaveValue(digestDefaultPrompt);
  await extra.fill(requirements);
  await expect(preview).toHaveValue(prompt);
  const listUrl = page.url();
  await save.click();
  await expect(dialog.getByRole('alert')).toHaveText('暂时无法保存汇总配置');
  await expect(preview).toHaveValue(prompt);
  await save.click();
  await expect(dialog).toHaveCount(0);
  await expect(card.getByText('汇总设置已保存。', {exact:true})).toBeVisible();
  await expect(card.locator('.topic-digest-status')).toContainText('排队中');
  await expect(page).toHaveURL(listUrl);
  await expect(page.getByRole('button', {name:'← 返回工作台'})).toHaveCount(0);
  await page.reload();
  await tab.click();
  await settings.click();
  await expect(preview).toHaveValue(prompt);
  await expect(extra).toHaveValue(requirements);
  await extra.fill('');
  await expect(preview).toHaveValue(digestDefaultPrompt);
  await save.click();
  await expect(dialog).toHaveCount(0);
  expect(mutations).toEqual(Array.from({length:3},()=>['PUT','/api/topics/digest/settings']));
});

for (const startStatus of [202, 200]) test(`PRD6282 日报齐备时手动生成汇总并进入原生会话（${startStatus}），同日存档后不可再生成`, async ({page}) => {
  const scope = (await (await page.request.get('/api/config')).json()).topicScope;
  const date = '2026-01-02', url = 'https://example.feishu.cn/docx/ManualDigest';
  const topic = {topicId:'62820000-0000-4000-8000-000000000002',question:'已发布的专题日报'};
  const daily = {id:'ready-daily',topic:{...topic,window:{display:date}},status:'ready',
    publication:{status:'published',url:'https://example.feishu.cn/docx/ReadyDaily'}};
  const task = {id:'62820000-0000-4000-8000-000000000001',direction:'专题日报汇总 · '+date,
    status:startStatus === 202 ? 'queued' : 'running',createdAt:date+'T01:00:00Z',nativeSession:true,
    nativeSessionId:'manual-digest-native-session'};
  const gate = Promise.withResolvers();
  let phase = 'waiting', requests = 0;
  await page.route(/\/api\/topics(?:\?.*)?$/, route => route.fulfill({json:{
    items:[{id:'ready-topic',topic,status:'ready',dailyReports:[phase === 'waiting' ? {...daily,status:'running',publication:{status:'pending'}} : daily]}],
    digestDate:date, digestPrompt:digestDefaultPrompt, digestCanCreate:phase === 'ready',
    digest:phase === 'archived' ? {date,url} : null,
    digestGeneration:phase === 'waiting' ? {date,status:'waiting'} : phase === 'ready' ? null
      : {date,status:phase === 'archived' ? 'sent' : task.status,taskId:task.id},
  }}));
  await page.route('**/api/topics/digest/start', async route => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().postDataJSON()).toEqual({scope});
    requests++;
    await gate.promise;
    phase = 'active';
    const returnedTask = startStatus === 202 ? {...task,nativeSessionId:undefined} : task;
    await route.fulfill({status:startStatus,json:{date,status:task.status,task:returnedTask}});
  });
  await page.route('**/api/tasks/'+task.id, route => route.fulfill({json:{task}}));
  await page.goto('/');
  await page.getByRole('button',{name:'主题追踪',exact:true}).click();
  const card = page.locator('.topic-digest-card');
  const create = card.getByRole('button',{name:'生成汇总',exact:true});
  await expect(card.getByRole('heading',{name:'日报汇总',exact:true})).toBeVisible();
  await expect(card.getByRole('status')).toContainText('等待日报');
  await expect(create).toHaveCount(0);
  phase = 'ready';
  await page.getByRole('button',{name:'刷新',exact:true}).click();
  await expect(create).toBeEnabled();
  await create.dblclick();
  await expect(card.getByRole('button',{name:'正在提交…',exact:true})).toBeDisabled();
  await expect.poll(()=>requests).toBe(1);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  gate.resolve();
  await expect(page).toHaveURL(new RegExp('#'+task.id+'$'));
  await expect(page.getByRole('heading',{name:task.direction,exact:true})).toBeVisible();
  await expect(page.getByRole('region',{name:'DSH 原生会话'})).toBeVisible();

  phase = 'archived';
  await page.getByRole('button',{name:'← 返回工作台'}).click();
  await expect(card.getByRole('link',{name:'打开最新日报汇总'})).toHaveAttribute('href',url);
  await expect(card.getByRole('status')).toContainText('已完成');
  await expect(create).toHaveCount(0);
  expect(requests).toBe(1);
});

test('PRD6282 会话准备与启动失败不指向旧会话，提交错误显示在汇总卡片', async ({page}) => {
  const date = '2026-01-02', archive = {date:'2026-01-01',url:'https://example.feishu.cn/docx/PriorManualDigest'};
  const startIssue = '暂时无法核对飞书存储位置';
  const authError = '请先绑定飞书再生成日报汇总';
  const eligibilityError = '今天的专题日报尚未全部生成，请等日报补齐后再试';
  let status = 'preparing', requests = 0;
  await page.route(/\/api\/topics(?:\?.*)?$/, route => route.fulfill({json:{
    items:[], digest:archive, digestArchivedTaskId:'62820000-0000-4000-8000-000000000003', digestDate:date,
    digestPrompt:digestDefaultPrompt, digestCanCreate:status === 'start_failed',
    digestGeneration:{date,status,...(status === 'start_failed' && {startIssue})},
  }}));
  await page.route('**/api/topics/digest/start', route => {
    if (++requests === 1) return route.fulfill({status:428,json:{error:authError}});
    status = 'waiting';
    return route.fulfill({status:409,json:{error:eligibilityError}});
  });
  await page.goto('/');
  await page.getByRole('button',{name:'主题追踪',exact:true}).click();
  const listUrl = page.url(), card = page.locator('.topic-digest-card');
  const create = card.getByRole('button',{name:'生成汇总',exact:true});
  const details = card.getByRole('button',{name:'AI 会话详情',exact:true});
  await expect(card.getByRole('status')).toContainText('正在准备 AI 会话');
  await expect(card.getByRole('link',{name:'打开最新日报汇总'})).toHaveAttribute('href',archive.url);
  await expect(create).toHaveCount(0);
  await expect(details).toHaveCount(0);
  status = 'start_failed';
  await page.getByRole('button',{name:'刷新',exact:true}).click();
  await expect(card.getByRole('status')).toContainText('会话尚未创建');
  await expect(card.getByRole('status')).toContainText(startIssue);
  await expect(details).toHaveCount(0);
  await create.click();
  await expect(card.getByRole('alert')).toHaveText(authError);
  await expect(page).toHaveURL(listUrl);
  await create.click();
  await expect(card.getByRole('alert')).toHaveText(eligibilityError);
  await expect(card.getByRole('status')).toContainText('等待日报');
  await expect(create).toHaveCount(0);
  await expect(page).toHaveURL(listUrl);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(requests).toBe(2);
});

test('PRD6264 同日存档文档与失败任务状态同时可见，仍可打开现有会话', async ({page}) => {
  const date = '2026-01-02', url = 'https://example.feishu.cn/docx/SameDayArchive';
  const task = {id:'62640000-0000-4000-8000-000000000002',direction:'失败的汇总日报',status:'failed',
    createdAt:date+'T01:00:00Z',nativeSession:true,nativeSessionId:'failed-digest-native-session'};
  let canOpen = false, taskReads = 0;
  await page.route(/\/api\/topics(?:\?.*)?$/, route => route.fulfill({json:{items:[],digestDate:date,
    digest:{date,url}, digestPrompt:digestDefaultPrompt, digestRetryable:false,
    digestGeneration:{date,status:'failed',taskId:task.id},syncedAt:new Date().toISOString()}}));
  await page.route('**/api/tasks/'+task.id, route => {
    expect(route.request().method()).toBe('GET');
    taskReads++;
    return canOpen ? route.fulfill({json:{task}}) : route.fulfill({status:503,json:{error:'暂时无法读取会话'}});
  });
  await page.goto('/');
  await page.getByRole('button', {name:'主题追踪',exact:true}).click();
  const card = page.locator('.topic-digest-card');
  const link = card.getByRole('link', {name:'打开最新日报汇总'});
  await expect(link).toHaveAttribute('href',url);
  await expect(link.getByText(date,{exact:true})).toBeVisible();
  await expect(card.getByRole('status')).toContainText('本期任务 · '+date);
  await expect(card.getByRole('status')).toContainText('汇总生成失败');
  await expect(card.getByRole('status')).not.toContainText('已完成');
  await expect(card.getByRole('button',{name:'设置汇总 Prompt',exact:true})).toBeEnabled();
  await expect(page.getByRole('button',{name:'日报一键重试',exact:true})).toBeDisabled();
  await expect(card.getByRole('button',{name:/重试/})).toHaveCount(0);
  const details = card.getByRole('button', {name:'AI 会话详情',exact:true});
  await details.click();
  await expect(card.getByRole('alert')).toHaveText('暂时无法读取会话');
  expect(taskReads).toBe(1);
  canOpen = true;
  await details.click();
  await expect(page).toHaveURL(new RegExp('#'+task.id+'$'));
  await expect(page.getByRole('heading', {name:task.direction,exact:true})).toBeVisible();
  await expect(page.getByRole('region', {name:'DSH 原生会话'})).toBeVisible();
});

test('仅汇总失败可从顶部重试，等待宿主接收时可打开本期原生会话', async ({page}) => {
  const scope = (await (await page.request.get('/api/config')).json()).topicScope;
  const date = '2026-01-02', previousDate = '2026-01-01', taskId = '62640000-0000-4000-8000-000000000003';
  const url = 'https://example.feishu.cn/docx/CompletedDigest', previousUrl = 'https://example.feishu.cn/docx/PreviousDigest';
  const archivedTaskId = '62640000-0000-4000-8000-000000000005';
  const task = {id:taskId,direction:'正在重试的汇总日报',status:'running',
    createdAt:date+'T01:00:00Z',nativeSession:true,nativeSessionId:'retrying-digest-native-session'};
  let status = 'failed', archivedReads = 0;
  const mutations = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/topics') && request.method() !== 'GET') mutations.push([request.method(), path]);
  });
  await page.route(/\/api\/topics(?:\?.*)?$/, route => route.fulfill({json:{
    items:[], digestDate:date, digestPrompt:digestDefaultPrompt, digestRetryable:status === 'failed',
    digest:status === 'sent' ? {date,url} : {date:previousDate,url:previousUrl},
    digestArchivedTaskId:status === 'sent' ? taskId : archivedTaskId,
    digestGeneration:{date,status,taskId}, syncedAt:new Date().toISOString(),
  }}));
  await page.route('**/api/tasks/'+taskId, route => route.fulfill({json:{task}}));
  await page.route('**/api/tasks/'+archivedTaskId, route => {
    archivedReads++;
    return route.fulfill({status:404,json:{error:'误打开之前存档的汇总会话'}});
  });
  await page.route('**/api/topics/retry-failed-dailies', route => {
    expect(route.request().postDataJSON()).toEqual({scope});
    status = 'retry_queued';
    return route.fulfill({status:202,json:{accepted:0,rejected:[],digestRetry:'submitted'}});
  });
  await page.goto('/');
  await page.getByRole('button', {name:'主题追踪',exact:true}).click();
  const card = page.locator('.topic-digest-card');
  const retry = page.getByRole('button', {name:'日报一键重试',exact:true});
  const link = card.getByRole('link', {name:'打开最新日报汇总'});
  const taskStatus = card.getByRole('status');
  await expect(link).toHaveAttribute('href',previousUrl);
  await expect(taskStatus).toContainText('汇总生成失败');
  await expect(card.getByRole('button',{name:/重试/})).toHaveCount(0);
  await expect(retry).toBeEnabled();
  const listUrl = page.url();
  await retry.click();
  await expect(page.locator('.topic-batch-result').getByRole('status')).toHaveText('汇总重试已排队，将向日报汇总的 AI 会话发送 Prompt。');
  await expect(taskStatus).toContainText('等待发送 Prompt');
  await expect(retry).toBeDisabled();
  await expect(link).toHaveAttribute('href',previousUrl);
  await expect(page).toHaveURL(listUrl);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(taskStatus).toContainText('本期任务 · '+date);
  await expect(link).toHaveAttribute('href',previousUrl);
  await expect(page).toHaveURL(listUrl);
  await card.getByRole('button',{name:'AI 会话详情',exact:true}).click();
  await expect(page).toHaveURL(new RegExp('#'+taskId+'$'));
  await expect(page.getByRole('heading',{name:task.direction,exact:true})).toBeVisible();
  await expect(page.getByRole('region',{name:'DSH 原生会话'})).toBeVisible();
  expect(archivedReads).toBe(0);
  status = 'running';
  await page.getByRole('button',{name:'← 返回工作台'}).click();
  await expect(taskStatus).toContainText('生成中');
  status = 'sent';
  await expect(taskStatus).toContainText('已完成', {timeout:10000});
  await expect(taskStatus).toContainText('汇总已生成并发送飞书通知。');
  await expect(link).toHaveAttribute('href',url);
  await expect(card.getByRole('button',{name:'AI 会话详情',exact:true})).toBeEnabled();
  expect(mutations).toEqual([['POST','/api/topics/retry-failed-dailies']]);
});

test('没有失败记录时也可一键重试当天漏启动的日报', async ({page}) => {
  const scope = (await (await page.request.get('/api/config')).json()).topicScope;
  let attempts = 0;
  await page.route(/\/api\/topics(?:\?.*)?$/, route => route.fulfill({json:{
    items:[], missingDailyCount:attempts ? 0 : 1,
  }}));
  await page.route('**/api/topics/retry-failed-dailies', route => {
    expect(route.request().postDataJSON()).toEqual({scope});
    attempts++;
    return route.fulfill({status:202,json:{accepted:1,rejected:[],digestRetry:null}});
  });
  await page.goto('/');
  await page.getByRole('button',{name:'主题追踪',exact:true}).click();
  const retry = page.getByRole('button',{name:'日报一键重试',exact:true});
  await retry.click();
  await expect(page.locator('.topic-batch-result')).toContainText('已提交 1 份主题日报重试');
  await expect(retry).toBeDisabled();
  expect(attempts).toBe(1);
});

test('当天唯一未完成的日报是已中断时，一键重试仍可用', async ({page}) => {
  const topic = {topicId:'66666666-6666-4666-8666-666666666666',question:'当天中断的专题'};
  await page.route(/\/api\/topics(?:\?.*)?$/, route => route.fulfill({json:{
    digestDate:'2026-12-13',missingDailyCount:0,digestRetryable:false,items:[{
      id:'interrupted-topic',topic,status:'interrupted',totalReport:null,dailyReports:[{
        id:'interrupted-daily',topic:{...topic,window:{display:'当期区间'}},status:'interrupted',
        publication:{status:'pending'},scheduled:{kind:'topic',scheduledFor:'2026-12-13T02:00:00.000Z'},
      }],
    }],
  }}));
  await page.goto('/');
  await page.getByRole('button',{name:'主题追踪',exact:true}).click();
  await expect(page.getByRole('button',{name:'日报一键重试',exact:true})).toBeEnabled();
});

for (const digestWaiting of [false, true]) test(`专题列表一键重试显示部分提交结果${digestWaiting ? '和汇总等待状态' : ''}`, async ({page}) => {
 const scope = (await (await page.request.get('/api/config')).json()).topicScope;
 const topic = {topicId:'66666666-6666-4666-8666-666666666666',question:'日报一键重试验收',workflowVersion:468};
 const day = '2026-11-22';
 const daily = {id:'batch-daily',topic:{...topic,window:{display:day,reportDate:day}},direction:'专题日报 · '+day,status:'failed',publication:{status:'failed'}};
 const blocked = {...daily,id:'blocked-daily',direction:'专题日报 · 任务乙',topic:{...topic,window:{display:'任务乙',reportDate:day}}};
 const archive = {date:'2026-11-21',url:'https://example.feishu.cn/docx/PriorDigest'};
 const archivedTask = {id:'62640000-0000-4000-8000-000000000004',direction:'上一期汇总日报',status:'ready',
   createdAt:archive.date+'T01:00:00Z',nativeSession:true,nativeSessionId:'archived-digest-native-session'};
 let accepted = false, requests = 0;
 await page.route(/\/api\/topics(?:\?.*)?$/, route => route.fulfill({json:{items:[
   {id:'batch-topic',topic,status:'ready',totalReport:null,dailyReports:[accepted?{...daily,status:'queued',stage:'queued'}:daily,blocked]},
 ],digestDate:day, digestPrompt:digestDefaultPrompt, digestRetryable:digestWaiting && !accepted,
 ...(digestWaiting && {digest:archive, digestArchivedTaskId:archivedTask.id,
   digestGeneration:{date:day,status:accepted?'waiting':'failed'}}), syncedAt:new Date().toISOString()}}));
 if (digestWaiting) await page.route('**/api/tasks/'+archivedTask.id, route => route.fulfill({json:{task:archivedTask}}));
 await page.route('**/api/topics/retry-failed-dailies', route => {
   expect(route.request().method()).toBe('POST');
   expect(route.request().postDataJSON()).toEqual({scope});
   requests++;
   accepted = true;
   return route.fulfill({status:202,json:{accepted:1,rejected:[{id:blocked.id,title:blocked.direction,error:'任务正在执行，请勿重复重试'}],
     ...(digestWaiting && {digestRetry:'waiting'})}});
 });
 await page.goto('/');
 await page.getByRole('button',{name:'主题追踪',exact:true}).click();
 await page.getByRole('button',{name:'日报一键重试',exact:true}).click();
 const result = page.locator('.topic-batch-result').getByRole('status');
 await expect(result).toContainText('已提交 1 份主题日报重试');
 await expect(result).toContainText('1 份未能提交');
 const card = page.locator('.topic-digest-card');
 if (digestWaiting) {
   await expect(result).toContainText('日报汇总正在等待日报补齐，全部恢复后将自动重试。');
   await expect(card.getByRole('status')).toContainText('等待日报');
   await expect(card.getByRole('link',{name:'打开最新日报汇总'})).toHaveAttribute('href',archive.url);
 } else {
   await expect(result).not.toContainText('汇总');
 }
 await page.getByText('查看未提交原因',{exact:true}).click();
 await expect(page.getByText('专题日报 · 任务乙：任务正在执行，请勿重复重试',{exact:true})).toBeVisible();
 await page.getByRole('button',{name:'查看主题：'+topic.question,exact:true}).click();
 await expect(page.locator('.topic-report-card').filter({hasText:day}).locator('.task-status')).toHaveText('排队中');
 await expect(page.getByRole('button',{name:'日报一键重试',exact:true})).toHaveCount(0);
 if (digestWaiting) {
   await page.getByRole('button',{name:'← 返回主题列表'}).click();
   const details = card.getByRole('button',{name:'AI 会话详情',exact:true});
   await expect(details).toHaveAccessibleDescription('打开 '+archive.date+' 已存档汇总的 AI 会话');
   await details.click();
   await expect(page.getByRole('heading',{name:archivedTask.direction,exact:true})).toBeVisible();
   await expect(page).toHaveURL(new RegExp('#'+archivedTask.id+'$'));
 }
 expect(requests).toBe(1);
});

test('专题日报启动失败显示原因并按原计划日期提交重试', async ({page}) => {
  const {topicScope:scope} = await (await page.request.get('/api/config')).json();
  const topicId = '66666666-6666-4666-8666-666666666667';
  const topic = {topicId,question:'定时启动失败验收',workflowVersion:468};
  const date = '2026-12-08';
  const window = '2026-12-07 00:00 至 2026-12-08 00:00（北京时间，结束时间不含）';
  const failure = {topicId,date,window,scheduledFor:date+'T02:00:00.000Z',error:'未找到飞书 CLI'};
  let submitted = false;
  await page.route(/\/api\/topics(?:\?.*)?$/, route => route.fulfill({json:{items:[{
    id:'failed-dispatch',topic,status:'ready',totalReport:null,dailyDispatchFailures:submitted?[]:[failure],
    dailyReports:submitted?[{id:'recovered-daily',topic:{...topic,window:{display:window}},status:'queued'}]:[],
  }],digestDate:'2026-12-09'}}));
  await page.route('**/api/topics/'+topicId+'/daily-retry', route => {
    expect(route.request().postDataJSON()).toEqual({scope,date});
    submitted = true;
    return route.fulfill({status:202,json:{accepted:1,rejected:[]}});
  });
  await page.goto('/');
  await page.getByRole('button',{name:'主题追踪',exact:true}).click();
  await expect(page.getByRole('button',{name:'日报一键重试',exact:true})).toBeDisabled();
  const card = page.getByRole('button',{name:'查看主题：'+topic.question,exact:true});
  await expect(card).toContainText('1 期日报启动失败');
  await card.click();
  await expect(page.getByRole('heading',{name:date+' 10:00（北京时间）'})).toBeVisible();
  await expect(page.getByText(failure.error,{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'重试本期'}).click();
  await expect(page.getByRole('button',{name:'重试本期'})).toHaveCount(0);
  await expect(page.locator('.topic-report-card').filter({hasText:window}).locator('.task-status')).toHaveText('排队中');
});

test('PRD7466 历史汇总日报与专题详情分离，保留顶部汇总和飞书原文链接', async ({page}) => {
  const {topicScope:scope} = await (await page.request.get('/api/config')).json();
  const topic = {topicId:'74660000-0000-4000-8000-000000000001',question:'市场追踪专题'};
  const daily = {id:'individual-daily',topic:{...topic,window:{display:'单专题日报'}},status:'ready',
    publication:{status:'published',url:'https://example.feishu.cn/docx/IndividualDaily'}};
  const items = [
    {date:'2026-11-25',url:'https://example.feishu.cn/docx/LatestDigest?from=archive'},
    {date:'2026-11-21',url:'https://example.feishu.cn/docx/LegacyDigest'},
  ];
  await page.route(/\/api\/topics(?:\?.*)?$/, route => route.fulfill({json:{
    items:[{id:'history-topic',topic,status:'ready',totalReport:null,dailyReports:[daily]}],
    digest:items[0], digestDate:'2026-11-26', digestPrompt:digestDefaultPrompt,
  }}));
  let requests = 0, start, finishRefresh;
  const refreshing = new Promise(resolve => { finishRefresh = resolve; });
  const gate = new Promise(resolve => { start = resolve; });
  await page.route('**/api/topics/digest/history?*', async route => {
    expect(route.request().method()).toBe('GET');
    expect(new URL(route.request().url()).searchParams.get('scope')).toBe(scope);
    if (++requests === 1) {
      await gate;
      return route.fulfill({status:502,json:{error:'未能完整读取飞书汇总归档'}});
    }
    if (requests === 3) {
      expect(new URL(route.request().url()).searchParams.get('snapshot')).toBe('true');
      return route.fulfill({json:{items,hasConflicts:false,refresh:true}});
    }
    if (requests === 4) {
      expect(new URL(route.request().url()).searchParams.has('snapshot')).toBe(false);
      await refreshing;
    }
    return route.fulfill({json:requests === 2 ? {items, hasConflicts:true} : {items:[], hasConflicts:false}});
  });
  await page.goto('/');
  await page.getByRole('button',{name:'主题追踪',exact:true}).click();
  const query = page.getByRole('textbox',{name:'搜索主题'});
  await query.fill('市场');
  const top = page.locator('.topic-digest-card');
  await expect(top.getByRole('link',{name:'打开最新日报汇总'})).toHaveAttribute('href',items[0].url);
  expect(requests).toBe(0);
  const entry = top.getByRole('button',{name:'历史汇总日报',exact:true});
  await entry.click();
  await expect(page.getByRole('heading',{name:'历史汇总日报',exact:true})).toBeFocused();
  await expect(page.getByText('正在读取历史汇总日报…',{exact:true})).toBeVisible();
  start();
  const history = page.locator('section.industry-content');
  await expect(history.getByRole('alert')).toContainText('未能完整读取飞书汇总归档');
  await page.getByRole('button',{name:'重试读取',exact:true}).click();
  const cards = page.locator('.topic-digest-history-card');
  await expect(cards.getByRole('heading')).toHaveText(items.map(({date}) => '汇总日报 · '+date));
  for (const {date,url} of items) {
    const link = cards.getByRole('link',{name:`打开飞书原文：${date} 汇总日报`,exact:true});
    await expect(link).toHaveAttribute('href',url);
    await expect(link).toHaveAttribute('target','_blank');
  }
  await expect(history.getByRole('status')).toContainText('日期或文档链接无法核对');
  const originalViewport = page.viewportSize();
  for (const viewport of [{width:1440,height:900},{width:390,height:844}]) {
    await page.setViewportSize(viewport);
    const first = cards.first();
    await expect(first.getByRole('heading')).toHaveCSS('font-size', '15px');
    await expect(first.getByRole('link')).toHaveCSS('font-size', '13px');
    const layout = await first.evaluate(card => {
      const box = card.getBoundingClientRect();
      return { height:box.height, bottomGap:box.bottom-card.querySelector('a').getBoundingClientRect().bottom,
        overflow:document.documentElement.scrollWidth>innerWidth };
    });
    expect(layout.height).toBeLessThan(140);
    expect(layout.bottomGap).toBeGreaterThanOrEqual(12);
    expect(layout.overflow).toBe(false);
  }
  await page.setViewportSize(originalViewport);
  await expect(page.locator('.topic-card,.topic-report-card')).toHaveCount(0);
  await expect(page.locator(`a[href="${daily.publication.url}"]`)).toHaveCount(0);

  const back = page.getByRole('button',{name:'← 返回主题列表',exact:true});
  await back.click();
  await expect(entry).toBeFocused();
  await expect(query).toHaveValue('市场');
  await expect(top.getByRole('link',{name:'打开最新日报汇总'})).toHaveAttribute('href',items[0].url);
  await entry.click();
  await expect(cards).toHaveCount(2);
  await expect(history.getByRole('status')).toContainText('正在同步最新汇总日报');
  finishRefresh();
  await expect(page.getByRole('heading',{name:'暂无历史汇总日报',exact:true})).toBeVisible();
  await back.click();
  await page.getByRole('button',{name:'查看主题：'+topic.question,exact:true}).click();
  await expect(page.getByRole('link',{name:'打开主题日报',exact:false})).toHaveAttribute('href',daily.publication.url);
  expect(requests).toBe(4);
});

for(const asynchronous of [false,true])test(`PRD519 删除专题确认、取消、整卡点击隔离与${asynchronous?'异步续查':'刷新竞态'}`,async({page})=>{
 const topicId='33333333-3333-4333-8333-333333333333',question='删除流程验收专题';
 const total={id:'delete-total',direction:'专题总报 · '+question,status:'ready',createdAt:'2026-11-16T01:00:00Z',topic:{topicId,question,workflowVersion:468},publication:{status:'published',url:'https://example.feishu.cn/docx/DeleteTotal'}};
 const card={...total,totalReport:total,dailyReports:[],schedule:{enabled:true,time:'10:10'}};
 let deleted=false,attempts=0,delayNext=false,waiting=false,release;
 const gate=new Promise(resolve=>{release=resolve;});
 const scope=(await(await page.request.get('/api/config')).json()).topicScope;
 await page.route(/\/api\/topics(?:\?.*)?$/,async route=>{
  const snapshot=deleted?[]:[card];if(delayNext){delayNext=false;waiting=true;await gate;}
  await route.fulfill({json:{items:snapshot,syncedAt:new Date().toISOString()}});
 });
 await page.route('**/api/topics/'+topicId+'/deletion?*',route=>route.fulfill({json:{topicId,question,scope,confirmation:'a'.repeat(64),totalCount:1,dailyCount:2,status:'ready'}}));
 await page.route('**/api/topics/'+topicId,async route=>{
  expect(route.request().method()).toBe('DELETE');expect(route.request().postDataJSON()).toEqual({scope,confirmation:'a'.repeat(64),confirmed:true});attempts++;
  if(asynchronous&&attempts===1)return route.fulfill({status:202,json:{status:'pending',message:'飞书正在处理删除，请稍后继续核对。'}});
  deleted=true;await route.fulfill({json:{status:'deleted',topicId}});
 });
 await page.goto('/');await page.getByRole('button',{name:'主题追踪',exact:true}).click();await expect(page.locator('.topic-card')).toHaveCount(1);
 await page.getByRole('button',{name:'删除主题：'+question,exact:true}).click();
 const dialog=page.getByRole('dialog',{name:'删除主题？'});await expect(dialog).toBeVisible();await expect(page.getByRole('heading',{level:1,name:question,exact:true})).toHaveCount(0);
 await expect(dialog).toContainText('总报 1 份 · 日报 2 份');await expect(dialog).toContainText('飞书回收站');
 await dialog.getByRole('button',{name:'取消',exact:true}).click();await expect(dialog).toHaveCount(0);expect(attempts).toBe(0);
 if(!asynchronous){delayNext=true;await page.getByRole('button',{name:'刷新',exact:true}).click();await expect.poll(()=>waiting).toBe(true);}
 await page.getByRole('button',{name:'删除主题：'+question,exact:true}).click();await expect(dialog.getByRole('button',{name:'确认删除',exact:true})).toBeEnabled();
 await page.screenshot({path:'artifacts/prd519-topic-delete-confirm.png',fullPage:true});
 await dialog.getByRole('button',{name:'确认删除',exact:true}).click();
 if(asynchronous){await expect(dialog.getByRole('status')).toHaveText('飞书正在处理删除，请稍后继续核对。');await expect(page.locator('.topic-card')).toHaveCount(1);await dialog.getByRole('button',{name:'继续核对',exact:true}).click();}
 await expect(dialog).toHaveCount(0);await expect(page.locator('.topic-card')).toHaveCount(0);release();
 await page.getByRole('button',{name:'刷新',exact:true}).click();await expect(page.locator('.topic-card')).toHaveCount(0);
 await expect(page.locator('.industry-workbench-nav [title="主题追踪"] span')).toHaveText('0');
 expect(attempts).toBe(asynchronous?2:1);
 await page.screenshot({path:'artifacts/prd519-topic-deleted.png',fullPage:true});
});

test('PRD519 删除范围核对失败不能提交，可取消且不影响其他专题',async({page})=>{
 const question='运行中的专题',topicId='44444444-4444-4444-8444-444444444444';let deletes=0;
 await page.route(/\/api\/topics(?:\?.*)?$/,route=>route.fulfill({json:{items:[{id:'busy-topic',status:'running',topic:{topicId,question},totalReport:null,dailyReports:[]}],syncedAt:new Date().toISOString()}}));
 await page.route('**/api/topics/'+topicId+'/deletion?*',route=>route.fulfill({status:409,json:{error:'该专题有调研正在执行，请完成后再删除'}}));
 await page.route('**/api/topics/'+topicId,route=>{deletes++;return route.fulfill({json:{status:'deleted'}});});
 await page.goto('/');await page.getByRole('button',{name:'主题追踪',exact:true}).click();
 await page.getByRole('button',{name:'删除主题：'+question,exact:true}).click();const dialog=page.getByRole('dialog');
 await expect(dialog.getByRole('alert')).toContainText('调研正在执行');await expect(dialog.getByRole('button',{name:'确认删除',exact:true})).toBeDisabled();
 await page.keyboard.press('Escape');await expect(dialog).toHaveCount(0);await expect(page.locator('.topic-card')).toHaveCount(1);expect(deletes).toBe(0);
});

test('启动主题追踪展示服务端查重进度，调研会话先于日报设置完成打开',async({page})=>{
  const task={id:'a7170000-0000-4000-8000-000000000002',topic:{topicId:'a7170000-0000-4000-8000-000000000001',question:'快速启动验证'},
    createdAt:new Date().toISOString(),direction:'主题初始总报 · 快速启动验证',status:'queued',publication:{status:'pending'},autoDaily:{status:'pending',time:'10:00'}};
  const gate=Promise.withResolvers();
  await page.route('**/api/topic-starts/*',route=>route.fulfill({json:{stage:'matching'}}));
  await page.route('**/api/topics',async route=>{
    if(route.request().method()!=='POST') return route.fulfill({json:{items:[]}});
    expect(route.request().headers().prefer).toBe('respond-async');
    await gate.promise;
    await route.fulfill({status:202,json:task});
  });
  await page.route('**/api/tasks/'+task.id,route=>route.fulfill({json:{task}}));
  await page.goto('/');
  await page.getByRole('button',{name:'主题追踪',exact:true}).click();
  await page.getByRole('button',{name:'启动主题追踪',exact:true}).click();
  const dialog=page.getByRole('dialog');
  await dialog.getByLabel('调研方向',{exact:true}).fill(task.topic.question);
  await dialog.getByRole('button',{name:'启动',exact:true}).click();
  try { await expect(dialog.getByText('正在检查同名专题…')).toBeVisible(); }
  finally { gate.resolve(); }
  await expect(page.getByText('正在后台设置每日 10:00 的主题日报…')).toBeVisible();
  task.autoDaily.status='unconfirmed';
  await expect(page.getByRole('alert').filter({hasText:'未能确认启用主题日报'})).toBeVisible();
});

test('PRD11506 主题卡片独立启停日报，失败保留状态，重新开启沿用原配置', async ({page, request})=>{
  const topicId='11506000-0000-4000-8000-000000000001';
  const topic={topicId,question:'芯片供需追踪',sources:['全网'],requirements:'核实日期'};
  const path='/api/topics/'+topicId+'/schedule';
  const read=async()=> (await request.get(path)).json();
  const scope=(await (await request.get('/api/config')).json()).topicScope;
  const data={time:'23:58',range:{startDaysAgo:2,startTime:'16:15',endDaysAgo:0,endTime:'08:00'},
    research:{question:topic.question,sources:['企业官网'],requirements:'按公司归类'},enabled:true};
  expect((await request.get(path+'?scope=wrong')).status()).toBe(409);
  expect((await request.put(path+'?scope=wrong',{data})).status()).toBe(409);
  await expect(await request.put(path,{data})).toBeOK();
  await page.route(/\/api\/topics(?:\?.*)?$/,async route=>route.fulfill({json:{items:[
    {id:'total-11506',topic,status:'ready',dailyReports:[],schedule:await read()},
  ]}}));
  let stops=0;
  await page.route(url=>url.pathname===path,async route=>{
    const req=route.request();
    if(req.method()!=='GET')expect(new URL(req.url()).searchParams.get('scope')).toBe(scope);
    if(req.method()==='DELETE' && ++stops===1)return route.fulfill({status:503,json:{error:'关闭失败，请重试'}});
    return route.continue();
  });
  try {
    await page.goto('/');
    await page.getByRole('button',{name:'主题追踪',exact:true}).click();
    const card=page.locator('.topic-card-wrap').filter({hasText:topic.question});
    const toggle=card.getByRole('checkbox',{name:'开启每日追踪'});
    await expect(toggle).toBeChecked();
    await toggle.click();
    await expect(card.getByRole('alert')).toContainText('关闭失败');
    await expect(toggle).toBeChecked();
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await expect(card.getByRole('alert')).toHaveCount(0);
    await expect(card.getByRole('button',{name:/设置日报/})).toBeVisible();
    expect(await read()).toMatchObject({...data,enabled:false});
    await toggle.click();
    await expect(toggle).toBeChecked();
    expect(await read()).toMatchObject(data);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.reload();
    await expect(toggle).toBeChecked();
    expect(stops).toBe(2);
  } finally {
    await request.delete(path,{params:{scope}});
  }
});
