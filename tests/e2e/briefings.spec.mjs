import {test,expect} from '@playwright/test';
import {reportWindow} from '../../src/briefing-prompt.mjs';

const card = (page,name) => page.getByRole('article',{name,exact:true});
const button = (target,name) => target.getByRole('button',{name,exact:true});

test('每日和每周追踪设置与启动主题追踪同色，保留历史按钮的次要样式', async ({page}) => {
  await page.goto('/?view=library');
  const background = 'rgb(72, 104, 178)', hover = 'rgb(54, 85, 147)';
  for (const [label, history] of [['设置每日追踪','历史日报'],['设置每周追踪','历史周报']]) {
    const settings = button(page,label);
    await expect(settings).toHaveCSS('background-color',background);
    await expect(settings).toHaveCSS('color','rgb(255, 255, 255)');
    await expect(button(page,history)).not.toHaveCSS('background-color',background);
    await settings.hover();
    await expect(settings).toHaveCSS('background-color',hover);
  }
  await page.mouse.move(0,0);
  await button(page,'主题追踪').click();
  const primary = button(page,'启动主题追踪');
  await expect(primary).toHaveCSS('background-color',background);
  await primary.hover();
  await expect(primary).toHaveCSS('background-color',hover);
});

test('公司日报周报：顶部卡片展示当期状态，历史独立且支持续聊与定时',async({page,request})=>{
  const created=await request.post('/api/briefings',{data:{kind:'daily',companies:['后摩智能'],dimensions:['技术路线'],sources:['全网']}});
  expect(created.status()).toBe(202);
  const task=await created.json();
  await expect.poll(async()=>(await(await request.get('/api/tasks/'+task.id)).json()).task.status).toBe('ready');
  await page.goto('/?view=library');
  const daily=card(page,'公司追踪日报'), weekly=card(page,'公司追踪周报');
  await expect(daily.getByRole('status',{name:'当前任务状态'})).toHaveText('已完成');
  await expect(daily.getByRole('link',{name:'当日日报'})).toHaveAttribute('href',/feishu.cn\/docx\//);
  await expect(weekly.getByRole('link',{name:'当周周报'})).toHaveCount(0);
  await expect(button(weekly,'AI 会话详情')).toHaveCount(0);
  await button(daily,'AI 会话详情').click();
  await expect(page).toHaveURL(new RegExp('#'+task.id+'$'));
  await button(page,'← 返回工作台').click();
  await expect(page.getByRole('button',{name:/^手动(每日追踪|生成周报)$/})).toHaveCount(0);
  await button(daily,'历史日报').click();
  await expect(page.getByRole('heading',{name:'历史日报',exact:true})).toBeVisible();
  await expect(page.getByRole('link',{name:'打开飞书日报'})).toHaveAttribute('href',/feishu.cn\/docx\//);
  await expect(page.getByText('本日无更新')).toBeVisible();
  const report=page.locator('.briefing-card').filter({hasText:/公司追踪日报：\d{4}\.\d{2}\.\d{2}日/}).first(),status=report.locator('.company-top .task-status');
  await expect(status).toHaveText('已完成');
  const cardBox=await report.boundingBox(),statusBox=await status.boundingBox();
  expect(statusBox.x).toBeGreaterThan(cardBox.x+cardBox.width/2);
  expect(statusBox.width).toBeLessThan(cardBox.width/2);
  expect(statusBox.y).toBeLessThan(cardBox.y+80);
  await page.getByRole('button',{name:'AI 会话详情'}).click();
  await button(page,'← 返回工作台').click();
  await button(page,'返回公司档案').click();
  await button(weekly,'历史周报').click();
  await button(page,'修改存储位置').click();
  const location = page.getByRole('dialog',{name:'修改存储位置'});
  await expect(location).toContainText('请选择周报文件夹');
  await button(location,'取消').click();
  await expect(page.getByText(/前七个完整自然日/)).toBeVisible();
  await expect(page.getByRole('heading',{name:'暂无周报记录'})).toBeVisible();
  await button(page,'返回公司档案').click();
  await button(weekly,'设置每周追踪').click();
  const weeklySettings=page.getByRole('dialog',{name:'设置每周追踪',exact:true});
  await expect(weeklySettings.getByLabel('发送时间（北京时间）')).toHaveValue('10:00');
  await expect(weeklySettings.getByLabel('每周')).toHaveValue('5');
  await expect(weeklySettings.getByRole('checkbox',{name:'全网',exact:true})).toBeChecked();
  const weeklyPrompt=weeklySettings.getByLabel('任务 Prompt',{exact:false});
  await expect(weeklyPrompt).toHaveValue(/^帮我统计【时间范围】内,【调研公司】在【全网】/);
  await expect(weeklyPrompt).toHaveValue(/【周报】目录中，名字为【公司追踪周报：XXXX\.XX\.XX日】/);
  await expect(weeklyPrompt).toHaveValue(/“本周无更新”的消息。否则向用户发送周报飞书文档链接。/);
  await expect(button(weeklySettings,'保存')).toBeDisabled();
  await weeklySettings.getByRole('checkbox',{name:'后摩智能',exact:true}).check();
  await weeklySettings.getByLabel('其他要求',{exact:true}).fill('保留人工备注');
  await weeklySettings.getByLabel('发送时间（北京时间）').fill('09:15');
  await expect(weeklyPrompt).toHaveValue(/【后摩智能】在【全网】.*并满足【保留人工备注】/);
  const expectedWeeklyPrompt=await weeklyPrompt.inputValue();
  await expect(weeklySettings.getByLabel('启用此定时任务')).toHaveCount(0);
  await expect(button(weeklySettings,'关闭每周追踪')).toHaveCount(0);
  await button(weeklySettings,'保存').click();
  await expect(weeklySettings).toHaveCount(0);
  const savedWeekly=await(await request.get('/api/briefings/schedule?kind=weekly')).json();
  expect(savedWeekly.enabled).toBe(true);
  expect(savedWeekly.research.prompt).toBeUndefined();
  await button(weekly,'设置每周追踪').click();
  await expect(weeklySettings.getByLabel('发送时间（北京时间）')).toHaveValue('09:15');
  await expect(weeklySettings.getByRole('checkbox',{name:'后摩智能',exact:true})).toBeChecked();
  await expect(weeklyPrompt).toHaveValue(expectedWeeklyPrompt);
  await weeklySettings.getByLabel('发送时间（北京时间）').fill('13:00');
  await button(weeklySettings,'关闭每周追踪').click();
  await expect(weeklySettings).toHaveCount(0);
  const stopped=await(await request.get('/api/briefings/schedule?kind=weekly')).json();
  expect(stopped.enabled).toBe(false);
  expect(stopped.time).toBe('09:15');
  expect(stopped.research.companies).toEqual(['后摩智能']);
  const weeklyToggle=weekly.getByRole('checkbox',{name:'开启每周追踪'});
  const dailyToggle=daily.getByRole('checkbox',{name:'开启每日追踪'});
  await expect(weeklyToggle).not.toBeChecked();
  await weeklyToggle.click();
  await expect(weeklyToggle).toBeChecked();
  await expect(dailyToggle).not.toBeChecked();
  expect(await (await request.get('/api/briefings/schedule?kind=weekly')).json()).toMatchObject({
    enabled:true,time:savedWeekly.time,weekday:savedWeekly.weekday,research:savedWeekly.research,
  });
  await weeklyToggle.click();
  await expect(weeklyToggle).not.toBeChecked();
  // No companies yet. Opening settings must not activate an empty plan.
  await dailyToggle.click();
  await expect(dailyToggle).not.toBeChecked();
  const dailySettings=page.getByRole('dialog',{name:'设置每日追踪',exact:true});
  await expect(dailySettings.getByLabel('发送时间（北京时间）')).toHaveValue('10:00');
  await expect(dailySettings.getByRole('checkbox',{name:'后摩智能',exact:true})).not.toBeChecked();
  const dailyPrompt=dailySettings.getByLabel('任务 Prompt',{exact:false});
  await expect(dailyPrompt).toHaveValue(/【日报】目录中，名字为【公司追踪日报：XXXX\.XX\.XX日】/);
  await expect(dailyPrompt).toHaveValue(/“本日无更新”的消息。否则向用户发送日报飞书文档链接。/);
  await dailySettings.getByRole('checkbox',{name:'后摩智能',exact:true}).check();
  await button(dailySettings,'保存').click();
  await expect(dailySettings).toHaveCount(0);
  await button(daily,'设置每日追踪').click();
  await expect(dailyToggle).toBeChecked();
  await button(dailySettings,'关闭每日追踪').click();
  await expect(dailySettings).toHaveCount(0);
  await expect(dailyToggle).not.toBeChecked();
  await dailyToggle.click();
  await expect(dailyToggle).toBeChecked();
  await expect(weeklyToggle).not.toBeChecked();
  await dailyToggle.click();
  await expect(dailyToggle).not.toBeChecked();
  expect((await(await request.get('/api/briefings/schedule?kind=daily')).json()).enabled).toBe(false);
  await button(daily,'历史日报').click();
  await expect(page.getByRole('link',{name:'打开飞书日报'})).toBeVisible();
});

test('PRD9158 已有定时配置使用只读 PRD 模板和其他要求',async({page})=>{
  const custom='请核对 {{时间范围}} 的融资轮次，并保留原始资料链接。\n【报告内容要求】同【启动公司调研】';
  await page.route('**/api/briefings/schedule?kind=daily',route=>route.fulfill({json:{
    kind:'daily',available:true,enabled:false,time:'08:30',weekday:5,
    research:{companies:['后摩智能'],dimensions:['技术路线'],sources:['全网'],requirements:'',prompt:custom},
  }}));
  let saved;
  await page.route('**/api/briefings/schedule',route=>{
    saved=route.request().postDataJSON();
    return route.fulfill({json:saved});
  });
  await page.goto('/?view=library');
  await button(card(page,'公司追踪日报'),'设置每日追踪').click();
  const dialog=page.getByRole('dialog',{name:'设置每日追踪',exact:true});
  const preview = dialog.getByLabel('任务 Prompt',{exact:false});
  await expect(preview).not.toBeEditable();
  await expect(preview).not.toHaveValue(custom);
  await dialog.getByRole('textbox',{name:'其他要求',exact:true}).fill('标注融资来源');
  await expect(preview).toHaveValue(/【标注融资来源】/);
  await dialog.getByLabel('发送时间（北京时间）').fill('08:45');
  await button(dialog,'保存').click();
  await expect(dialog).toHaveCount(0);
  expect(saved.time).toBe('08:45');
  expect(saved.research.requirements).toBe('标注融资来源');
  expect(saved.research).not.toHaveProperty('prompt');
});

test('PRD7974 公司追踪启动前说明自动时间，调研已提交与计划登记失败分别展示',async({page,request})=>{
  const accepted=await request.post('/api/industry/tasks',{data:{companies:['光羽芯辰'],dimensions:['技术路线'],sources:['全网']}});
  expect(accepted.status()).toBe(202);
  const task=await accepted.json();
  await page.route('**/api/industry/tasks',async route=>{
    expect(route.request().headers()['x-start-briefing-schedules']).toBe('true');
    await route.fulfill({status:202,json:{...task,autoBriefings:{daily:'enabled',weekly:'unconfirmed'}}});
  });
  await page.goto('/?view=library');
  await button(page,'启动公司追踪').first().click();
  const start=page.getByRole('dialog',{name:'启动公司追踪',exact:true});
  await expect(start.getByText(/北京时间每天 10:00、每周五 10:00/)).toBeVisible();
  await start.getByRole('checkbox',{name:'光羽芯辰',exact:true}).check();
  await button(start,'启动').click();
  const notice=page.getByRole('status').filter({hasText:'已启用公司日报定时追踪'});
  await expect(notice).toContainText('本次调研已提交，但未确认启用公司周报');
  await expect(page).toHaveURL(new RegExp('#'+task.id+'$'));
});

test('当前报告卡片不拿旧报告冒充当期，重试原有任务',async({page})=>{
  const now=new Date('2026-11-06T01:30:00Z'); // Friday, Beijing time.
  await page.clock.setFixedTime(now);
  const previous=new Date('2026-11-05T01:30:00Z');
  const make=(kind,time,id,status)=>({id,createdAt:time.toISOString(),direction:'原有'+kind+'任务',status,briefing:{kind,window:reportWindow(kind,time)},publication:{status:'published',url:'https://example.feishu.cn/docx/'+id}});
  const failed=make('weekly',now,'22222222-2222-4222-8222-222222222222','failed');
  const daily=make('daily',previous,'33333333-3333-4333-8333-333333333333','ready');
  const priorWeekly=make('weekly',previous,'44444444-4444-4444-8444-444444444444','ready');
  let retried;
  await page.route('**/api/briefings?kind=**',route=>route.fulfill({json:{items:route.request().url().includes('kind=daily')?[daily]:[priorWeekly,failed]}}));
  const running={...failed,status:'running'};
  await page.route('**/api/tasks/'+failed.id,route=>route.fulfill({json:{task:running}}));
  await page.route('**/api/tasks/'+failed.id+'/retry',route=>{retried=route.request().postDataJSON();return route.fulfill({json:running});});
  await page.goto('/?view=library');
  await expect(card(page,'公司追踪日报').getByRole('status',{name:'当前任务状态'})).toHaveText('暂无任务');
  await expect(card(page,'公司追踪周报').getByRole('status',{name:'当前任务状态'})).toHaveText('失败');
  await expect(page.getByRole('link',{name:/当日日报|当周周报/})).toHaveCount(0);
  await expect(button(card(page,'公司追踪日报'),'AI 会话详情')).toHaveCount(0);
  await button(card(page,'公司追踪周报'),'AI 会话详情').click();
  await expect(page).toHaveURL(new RegExp('#'+failed.id+'$'));
  await button(page,'← 返回工作台').click();
  await button(card(page,'公司追踪周报'),'重试').click();
  await expect(page).toHaveURL(new RegExp('#'+failed.id+'$'));
  expect(retried).toEqual({stage:'research'});
});

test('FR02 通知失败可进入当前应用的机器人权限修复',async({page})=>{
 const posts=[];
 await page.route('**/api/briefings?kind=daily*',route=>route.fulfill({json:{items:[{id:'11111111-1111-4111-8111-111111111111',direction:'日报 · 2026-11-03 00:00 至 2026-11-03 23:59（北京时间）',status:'ready',stage:'done',createdAt:'2026-11-04T01:00:00.000Z',briefing:{window:{display:'2026-11-03 00:00 至 2026-11-03 23:59（北京时间）'}},publication:{status:'published',url:'https://example.feishu.cn/docx/DailyFixture',partial:false,noUpdates:false},notification:{status:'failed',error:'当前飞书应用尚未获得机器人发消息权限（im:message:send_as_bot）。'}}]}}));
 await page.route('**/api/feishu-registration',route=>{if(route.request().method()==='POST')posts.push(route.request().postDataJSON());return route.fulfill({json:{flowId:'22222222-2222-4222-8222-222222222222',status:'failed',error:'测试权限更新',expiresAt:new Date(Date.now()+600000).toISOString()}});});
 await page.goto('/?view=daily');
 await page.route('**/api/briefings/11111111-1111-4111-8111-111111111111/notify',route=>route.fulfill({json:{id:'11111111-1111-4111-8111-111111111111',direction:'日报',publication:{status:'published'},briefing:{window:{display:'昨天'}},notification:{status:'failed',error:'机器人缺少权限',diagnostic:{action:'repair_bot'}}}}));
 await page.getByRole('button',{name:'重试通知',exact:true}).click();
 await expect(page.getByRole('button',{name:'修复机器人权限',exact:true})).toHaveCount(0);
 await expect.poll(()=>posts.length).toBe(1);expect(posts[0]).toEqual({refresh:false,repairBot:true});
});


test('重试通知缺权限时修复后自动补发，成功后卡片立即更新',async({page})=>{
 let sends=0,done=false;
 const task={id:'77777777-7777-4777-8777-777777777777',direction:'日报 · 测试补发',status:'ready',createdAt:'2026-11-04T01:00:00.000Z',briefing:{window:{display:'昨天'}},publication:{status:'published',url:'https://example.feishu.cn/docx/Report'},notification:{status:'failed',error:'机器人缺少权限',diagnostic:{action:'repair_bot'}}};
 await page.route('**/api/briefings?kind=daily*',route=>route.fulfill({json:{items:[{...task,notification:sends>1?{status:'sent'}:task.notification}]}}));
 await page.route('**/api/briefings/'+task.id+'/notify',route=>{sends++;return route.fulfill({json:{...task,notification:sends>1?{status:'sent'}:task.notification}});});
 const flow={flowId:'88888888-8888-4888-8888-888888888888',status:'awaiting_scan',updatingApp:true,appId:'cli_fixture123',authorizationUrl:'https://open.feishu.cn/page/cli?user_code=fixture',expiresAt:new Date(Date.now()+600000).toISOString()};
 await page.route('**/api/feishu-registration',route=>route.fulfill({json:{...flow,status:done?'completed':'awaiting_scan'}}));
 await page.route('**/api/feishu-registration/qr/*',route=>route.fulfill({status:200,contentType:'image/png',body:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGQAAAABJRU5ErkJggg==','base64')}));
 await page.goto('/?view=daily');
 await page.getByRole('button',{name:'重试通知',exact:true}).click();await expect(page.getByRole('heading',{name:'确认应用权限更新'})).toBeVisible();expect(sends).toBe(1);
 done=true;await expect.poll(()=>sends).toBe(2);await expect(page.getByRole('dialog')).toHaveCount(0);
 await expect(page.getByText('飞书已推送')).toBeVisible();await expect(page.getByRole('button',{name:'重试通知',exact:true})).toHaveCount(0);
});

test('公司日报先保存正文，首页与历史页保留可用链接并区分公司档案同步失败',async({page})=>{
  const now=new Date('2026-12-15T02:00:00Z');
  await page.clock.setFixedTime(now);
  const url='https://example.feishu.cn/docx/Report';
  const task={id:'33333333-3333-4333-8333-333333333333',createdAt:now.toISOString(),direction:'公司追踪日报',status:'failed',
    stage:'waiting_save',briefing:{kind:'daily',window:reportWindow('daily',now)},publication:{url,status:'failed'},
    dailySave:{saved:true,detail:'公司档案同步失败'}};
  await page.route('**/api/briefings?kind=**',r=>r.fulfill({json:{items:r.request().url().includes('kind=daily')?[task]:[]}}));
  await page.goto('/?view=library');
  const daily=card(page,'公司追踪日报');
  await expect(daily.getByRole('status')).toHaveText('日报已保存');
  await expect(daily.getByRole('link',{name:'当日日报'})).toHaveAttribute('href',url);
  await expect(daily).toContainText('公司档案同步失败');
  await expect(button(daily,'仅重试保存')).toBeVisible();
  await button(daily,'历史日报').click();
  const history=page.locator('.briefing-card');
  await expect(history).toContainText('日报已保存');
  await expect(history).toContainText('公司档案同步失败');
  await expect(history.getByRole('link',{name:'打开飞书日报'})).toHaveAttribute('href',url);
  await expect(button(history,'仅重试保存')).toBeVisible();
});

test('报告卡片分开显示双端状态，微信补发须核对并确认',async({page})=>{
  const now=new Date(), url='https://example.feishu.cn/docx/ReviewReport';
  const task={id:'77777777-3333-4333-8333-333333333333',createdAt:now.toISOString(),direction:'公司追踪日报',status:'ready',
    briefing:{kind:'daily',window:reportWindow('daily',now)},publication:{url,status:'published',partial:true}};
  await page.route('**/api/briefings?kind=**',r=>r.fulfill({json:{items:r.request().url().includes('kind=daily')?[task]:[]}}));
  let count=0;
  await page.route('**/api/wechat/deliveries',r=>r.fulfill({json:[{link:url,version:'v1',connected:true,feishu:'sent',wechat:count?'sent':'unknown'}]}));
  await page.route('**/api/wechat/review',r=>{
    expect(r.request().postDataJSON()).toEqual({url,version:'v1',action:'resend'});
    count++;
    return r.fulfill({json:{ok:true}});
  });
  await page.goto('/?view=library');
  const daily=card(page,'公司追踪日报');
  await expect(daily).toContainText('飞书已推送');
  await expect(daily).not.toContainText('部分资料');
  await expect(daily).toContainText('微信 待核对');
  await button(daily,'补发微信').click();
  await button(daily,'取消').click();
  expect(count).toBe(0);
  await button(daily,'补发微信').click();
  await button(daily,'未收到，确认补发').click();
  await expect(daily.locator('.report-delivery')).toHaveText('飞书已推送，微信已推送');
  expect(count).toBe(1);
});

test('微信触限提示和按文档补发飞书各自独立',async({page})=>{
  const now=new Date(), url='https://example.feishu.cn/docx/QuotaReport';
  const task={id:'77777777-3333-4333-8333-333333333332',createdAt:now.toISOString(),direction:'公司追踪日报',status:'ready',
    briefing:{kind:'daily',window:reportWindow('daily',now)},publication:{url,status:'published'}};
  await page.route('**/api/briefings?kind=**',r=>r.fulfill({json:{items:r.request().url().includes('kind=daily')?[task]:[]}}));
  let sent=0;
  await page.route('**/api/wechat/deliveries',r=>r.fulfill({json:[{link:url,version:'v1',connected:true,
    feishuTaskId:task.id,feishu:sent?'sent':'failed',wechat:'failed',code:-2,awaitingReply:true}]}));
  await page.route('**/api/notifications/feishu-document',r=>{
    expect(r.request().postDataJSON()).toEqual({id:task.id,url});
    sent++;
    return r.fulfill({json:{ok:true}});
  });
  await page.goto('/?view=library');
  const daily=card(page,'公司追踪日报');
  const hint='微信暂时无法推送。请在微信私聊中给机器人发一条消息，工作台会自动尝试补发。';
  await expect(daily.getByText(hint,{exact:true})).toBeVisible();
  await button(daily,'补发飞书').click();
  await expect(daily).toContainText('飞书已推送');
  await expect(button(daily,'补发飞书')).toHaveCount(0);
  await expect(daily.getByText(hint,{exact:true})).toBeVisible();
  expect(sent).toBe(1);
});

test('报告和双端推送在卡片上独立展示退避、暂停及恢复',async({page})=>{
  const now=new Date(),url='https://example.feishu.cn/docx/RetryReport';
  const task={id:'77777777-3333-4333-8333-333333333334',createdAt:now.toISOString(),direction:'公司追踪日报',
    briefing:{kind:'daily',window:reportWindow('daily',now)},publication:{status:'pending'},status:'failed',
    reportRetry:{state:'waiting',attempts:1,nextAt:Date.parse('2026-12-18T01:31:00Z')}};
  await page.route('**/api/briefings?kind=**',r=>r.fulfill({json:{items:r.request().url().includes('kind=daily')?[task]:[]}}));
  await page.route('**/api/wechat/deliveries',r=>r.fulfill({json:[{link:url,feishu:'failed',wechat:'retrying',
    feishuDetail:{paused:'authorization'},wechatDetail:{retryCount:2,retryAt:Date.parse('2026-12-18T01:45:00Z')}}]}));
  await page.goto('/?view=library');
  const daily=card(page,'公司追踪日报');
  await expect(daily).toContainText('已自动重试 1/3 次 · 预计北京时间 09:31:00 重试');
  Object.assign(task,{publication:{url,status:'published'},status:'ready',reportRetry:{state:'recovered',attempts:2}});
  await page.reload();
  await expect(daily).toContainText('第 2 次自动重试成功');
  await expect(daily).toContainText('飞书推送等待原账号重新授权');
  await expect(daily).toContainText('微信推送已自动补发 2/3 次 · 北京时间 09:45:00 重试');
});
