import { test, expect } from '@playwright/test';
import { firstRunFixture, bound, registration, personal } from '../fixtures/first-run-browser.mjs';

const nav = page => page.getByRole('navigation', { name: '研究空间' });
const button = (target,name) => target.getByRole('button',{name,exact:true});
const composer = page => page.getByRole('dialog',{name:'启动主题追踪',exact:true});
const qr = page => page.getByRole('dialog').getByRole('img', { name: '飞书账号登录与应用绑定二维码' });
const start = page => button(page,'启动主题追踪').click();
function observeRequests(page) {
  const business = [], setupWrites = [];
  page.on('request', req => {
    const path = new URL(req.url()).pathname;
    // A name/link-only local projection is public; the cloud index and every write are not.
    const sharedRead = req.method() === 'GET' && path === '/api/industry/shared-company-cards' && !new URL(req.url()).search;
    if (!sharedRead && /^\/api\/(?:industry|topics|tasks|briefings|analysis|internal-materials)(?:\/|$)/.test(path)) business.push([req.method(),path]);
    if (req.method() !== 'GET' && /^\/api\/feishu-(?:cli|binding|registration|application)(?:\/|$)/.test(path)) setupWrites.push([req.method(),path]);
  });
  return {business,setupWrites};
}

test('云端未绑定仍能浏览工作台；深链、切换标签和后台轮询不触碰业务或启动绑定', async ({page}) => {
  await page.clock.install();
  const flow = await firstRunFixture(page);
  const requests = observeRequests(page);
  await page.goto('/?view=library#11111111-2222-4222-8222-333333333333');
  await expect(nav(page)).toBeVisible();
  await expect(page.getByRole('heading',{name:'公司档案',exact:true,level:1})).toBeVisible();
  await nav(page).getByRole('button',{name:/^友商分析/}).click();
  await expect(page.getByRole('heading',{name:'友商分析',level:1})).toBeVisible();
  await button(nav(page),'其他资料').click();
  await expect(page.getByRole('heading',{name:'其他资料',level:1})).toBeVisible();
  await button(page,'设置').click();
  await expect(page.getByRole('tab',{name:'平台日志'})).toBeVisible();
  await button(nav(page),'主题追踪').click();
  await expect(button(page,'启动主题追踪')).toBeEnabled();
  await expect(page.getByRole('heading',{name:/绑定飞书后.*主题/})).toBeVisible();
  await expect(page.getByRole('heading',{name:'暂无追踪主题'})).toHaveCount(0);
  await page.clock.fastForward(65000);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(requests).toEqual({business:[],setupWrites:[]});
  expect(flow.writes).toEqual([]);
});

test('延迟的身份读取不阻挡浏览，确认已绑定后自动读取所选标签，不弹出绑定', async ({page}) => {
  const flow = await firstRunFixture(page);
  flow.identity = bound;
  const requests = observeRequests(page);
  const sharedReads = [];
  page.on('request', req => { if (new URL(req.url()).pathname === '/api/industry/shared-company-cards') sharedReads.push(req.method()); });
  const arrived = Promise.withResolvers(), release = Promise.withResolvers();
  await page.route('**/api/feishu-binding',async route => {
    arrived.resolve(); await release.promise; return route.fallback();
  });
  await page.goto('/'); await arrived.promise;
  try {
    await expect(nav(page)).toBeVisible(); await button(nav(page),'公司追踪').click();
    await expect(page.getByRole('heading',{name:'公司档案',level:1})).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(requests.business).toEqual([]);
    expect(sharedReads).toEqual([]);
  } finally {release.resolve();}
  await expect(page.getByRole('button',{name:'管理飞书绑定 · 已绑定飞书：测试账号'})).toBeVisible();
  await expect(page.getByRole('heading',{name:'公司档案',level:1})).toBeVisible();
  await expect.poll(() => requests.business.some(([,path]) => path === '/api/industry/library')).toBe(true);
  expect(flow.writes).toEqual([]);
});

for (const [description,path,payload,status,error] of [
  ['配置读取失败','config',{error:'配置读取失败'},503,'配置读取失败'],
  ['配置缺少模式','config',{},200,'无法确认工作台运行模式'],
  ['身份读取失败','feishu-binding',{ error:'绑定读取失败' },503,'绑定读取失败'],
  ['身份不可用','feishu-binding',{ bound:false, available:false, code:'LARK_NETWORK_UNAVAILABLE', error:'暂时无法验证飞书授权' },200,'暂时无法验证飞书授权'],
]) test(`${description}不阻断浏览，弹窗内安全重试后继续原操作`, async ({page}) => {
  const flow = await firstRunFixture(page);
  const requests = observeRequests(page);
  let failed = true;
  flow.identity = bound;
  await page.route('**/api/'+path,route => failed ? route.fulfill({status,json:payload}) : route.fallback());
  await page.goto('/');
  await expect(nav(page)).toBeVisible();
  await start(page);
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('alert')).toContainText(error);
  await expect(composer(page)).toHaveCount(0);
  expect(requests.business).toEqual([]);
  expect(requests.setupWrites).toEqual([]);
  failed = false;
  await button(dialog,'重新检查绑定').click();
  await expect(composer(page)).toBeVisible();
  expect(flow.writes).toEqual([]);
});

test('已有应用不匹配时必须明确选择更换应用，不自动重新登记', async ({page}) => {
  const flow = await firstRunFixture(page);
  flow.identity = { bound:false, available:false, code:'APP_MISMATCH_OR_MISSING', error:'返回的应用与所选应用不一致' };
  await page.goto('/');
  await start(page);
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('alert')).toContainText('与所选应用不一致');
  expect(flow.writes).toEqual([]);
  await button(dialog,'更换应用').click();
  await expect(qr(page)).toBeVisible();
  expect(flow.writes).toEqual([['registration',{refresh:false}]]);
});

test('刷新页面不自动弹窗，再次选择功能复用原二维码', async ({page}) => {
  const flow = await firstRunFixture(page);
  flow.registration = registration;
  await page.goto('/');
  for (let i=0;i<2;i++) {
    if (i) await page.reload();
    await expect(nav(page)).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await start(page);
    await expect(qr(page)).toHaveAttribute('src', `/api/feishu-registration/qr/${registration.flowId}`);
  }
  expect(flow.writes).toEqual([]);
});

test('启动绑定失败后保留原因，只有手动重试才生成二维码', async ({page}) => {
  const flow = await firstRunFixture(page);
  const posts = [];
  await page.clock.install();
  await page.route('**/api/feishu-registration', route => {
    if (route.request().method() === 'POST') {
      posts.push(route.request().postDataJSON());
      if (posts.length === 1) return route.fulfill({ status:503, json:{error:'无法创建应用绑定流程'} });
    }
    return route.fallback();
  });
  await page.goto('/'); await start(page);
  const alert = page.getByRole('dialog').getByRole('alert');
  await expect(alert).toContainText('无法创建应用绑定流程');
  await page.clock.runFor(3500);
  await expect(alert).toContainText('无法创建应用绑定流程');
  expect(posts).toEqual([{refresh:false}]);
  await button(page,'重新获取应用绑定二维码').click();
  await expect(qr(page)).toBeVisible();
  await expect(alert).toHaveCount(0);
  await expect(composer(page)).toHaveCount(0);
  expect(posts).toEqual([{refresh:false},{refresh:true}]);
  expect(flow.writes).toEqual([['registration',{refresh:true}]]);
});

test('应用二维码图片读取失败时只重载同一个二维码，不生成新流程', async ({page}) => {
  const flow = await firstRunFixture(page);
  const urls = [];
  await page.route('**/api/feishu-registration/qr/**', route => {
    urls.push(new URL(route.request().url()));
    return urls.length === 1 ? route.fulfill({ status:503,body:'' }) : route.fallback();
  });
  await page.goto('/'); await start(page);
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('二维码未能加载');
  await button(page,'重试加载二维码').click();
  await expect.poll(() => qr(page).evaluate(img => img.complete && img.naturalWidth > 0)).toBe(true);
  expect(urls.map(u => u.pathname)).toEqual(Array(2).fill(`/api/feishu-registration/qr/${registration.flowId}`));
  expect(flow.writes).toEqual([['registration',{refresh:false}]]);
});

test('CLI 缺失不在首页自动安装；选中操作并补装后重新核验身份', async ({page}) => {
  const flow = await firstRunFixture(page);
  const cli = [];
  let ready = false;
  const release = Promise.withResolvers();
  const missing = {status:'missing',code:'LARK_CLI_NOT_FOUND',autoInstallEligible:true,managed:true,expectedVersion:'1.0.100'};
  await page.route('**/api/feishu-binding',route => route.fulfill({json:ready ? bound : {bound:false,available:false,code:missing.code,error:'未找到飞书 CLI'}}));
  await page.route('**/api/feishu-cli',async route => {
    if (route.request().method() === 'GET') return route.fulfill({json:missing});
    cli.push(route.request().postDataJSON()); await release.promise; ready = true;
    return route.fulfill({json:{status:'ready',version:'1.2.3'}});
  });
  const inspected = page.waitForResponse(r => new URL(r.url()).pathname === '/api/feishu-binding');
  await page.goto('/'); await inspected;
  await expect(nav(page)).toBeVisible();
  // A passive status check must settle without a deferred install.
  await page.waitForLoadState('networkidle');
  expect(cli).toEqual([]);
  await start(page);
  try {
    await expect(page.getByRole('dialog').getByRole('status')).toContainText('正在下载并校验工作台专用飞书 CLI 1.0.100');
    expect(flow.writes).toEqual([]);
  } finally { release.resolve(); }
  await expect(composer(page)).toBeVisible();
  expect(cli).toEqual([{}]); expect(flow.writes).toEqual([]);
});

test('取消主题操作后，迟到的登记成功响应不串入每周追踪；成功恢复周报而非日报', async ({page}) => {
  const flow = await firstRunFixture(page);
  const requests = observeRequests(page);
  const held = Promise.withResolvers(), release = Promise.withResolvers(), sent = Promise.withResolvers();
  let delayOldPoll = false;
  await page.route('**/api/feishu-registration', async route => {
    if (route.request().method() === 'GET' && delayOldPoll) {
      delayOldPoll = false; held.resolve(); await release.promise;
      await route.fulfill({json:{...registration,status:'completed',appId:'cli_cancelled'}}); sent.resolve(); return;
    }
    if (route.request().method() === 'DELETE') {
      flow.registration = {status:'idle'};
      return route.fulfill({json:flow.registration});
    }
    return route.fallback();
  });
  await page.goto('/'); await start(page);
  await expect(qr(page)).toBeVisible();
  delayOldPoll = true; await held.promise;
  try {
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(button(page,'启动主题追踪')).toBeFocused();
    await button(nav(page),'公司追踪').click();
    await button(page,'设置每周追踪').click();
    await expect(qr(page)).toBeVisible();
  } finally { release.resolve(); }
  await sent.promise;
  await expect(qr(page)).toBeVisible();
  expect(requests.business).toEqual([]);
  expect(flow.writes.every(([type]) => type === 'registration')).toBe(true);
  flow.identity = {...flow.identity,appId:bound.appId};
  flow.registration = {...flow.registration,status:'completed',appId:bound.appId};
  await button(page.getByRole('dialog'),'我已授权').click();
  const weekly = page.getByRole('dialog',{name:'设置每周追踪',exact:true});
  await expect(weekly.getByRole('combobox',{name:'每周',exact:true})).toBeVisible();
  await expect(composer(page)).toHaveCount(0);
  expect(flow.writes.filter(([type]) => type !== 'registration')).toEqual([['personal',{}],['complete',{flowId:personal.flowId}]]);
  expect(requests.business.filter(([method]) => method !== 'GET')).toEqual([]);
});

test('确认接口先报成功，身份复核仍未通过时不恢复操作；取消后不能迟到恢复', async ({page}) => {
  const flow = await firstRunFixture(page);
  flow.identity = {...flow.identity,...personal};
  const requests = observeRequests(page);
  const held = Promise.withResolvers(), release = Promise.withResolvers(), sent = Promise.withResolvers();
  let retrying = false;
  await page.route('**/api/feishu-binding/complete',route => route.fulfill({json:bound}));
  await page.route('**/api/feishu-binding',async route => {
    if (!retrying) return route.fallback();
    held.resolve(); await release.promise; await route.fulfill({json:bound}); sent.resolve();
  });
  await page.goto('/'); await start(page);
  await button(page.getByRole('dialog'),'我已授权').click();
  await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible();
  await expect(composer(page)).toHaveCount(0);
  expect(requests.business).toEqual([]);
  retrying = true;
  await button(page.getByRole('dialog'),'重新检查绑定').click();
  await held.promise;
  try {
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
  } finally { release.resolve(); }
  await sent.promise;
  await button(nav(page),'公司追踪').click();
  await expect(page.getByRole('heading',{name:'公司档案',level:1})).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(requests.business).toEqual([]);
});

test('从一键重试发起授权；确认期间不会写入，成功重新核对范围后只提交一次', async ({page}) => {
  const flow = await firstRunFixture(page);
  flow.identity = {...flow.identity,...personal};
  const calls = [], received = Promise.withResolvers(), release = Promise.withResolvers();
  const scope = (await (await page.request.get('/api/config')).json()).topicScope;
  await page.route(/\/api\/topics(?:\?.*)?$/,route => route.fulfill({json:{items:[],digestRetryable:calls.length === 0}}));
  await page.route('**/api/topics/retry-failed-dailies',route => {
    calls.push(route.request().postDataJSON());
    return route.fulfill({status:202,json:{accepted:0,rejected:[],digestRetry:'submitted'}});
  });
  await page.route('**/api/feishu-binding/complete',async route => {
    received.resolve(); await release.promise; return route.fallback();
  });
  await page.goto('/');
  await button(page,'日报一键重试').click();
  const confirm = button(page.getByRole('dialog'),'我已授权');
  await confirm.dblclick(); await received.promise;
  try {
    await expect(confirm).toBeDisabled(); expect(calls).toEqual([]);
  } finally {release.resolve();}
  await expect(page.getByRole('status').filter({hasText:'汇总重试已排队'})).toBeVisible();
  expect(calls).toEqual([{scope}]);
  expect(flow.writes).toEqual([['complete',{flowId:personal.flowId}]]);
});

test('本地模式未绑定也直接打开公司调研向导，不会发起飞书绑定', async ({page}) => {
  const flow = await firstRunFixture(page);
  await page.route('**/api/config',async route => {
    const response = await route.fetch();
    await route.fulfill({response,json:{...await response.json(),cloudOnly:false,mode:'demo'}});
  });
  const requests = observeRequests(page);
  await page.goto('/?view=library');
  const name='启动公司追踪';
  await button(page,name).first().click();
  const dialog = page.getByRole('dialog',{name,exact:true});
  await expect(dialog.getByRole('checkbox',{name:'全网',exact:true})).toBeVisible();
  expect(flow.writes).toEqual([]); expect(requests.setupWrites).toEqual([]);
});

test('访客可在报错弹窗和平台日志查看脱敏授权诊断，不读完整日志、不发起授权', async ({page})=>{
  await page.setViewportSize({width:390,height:760});
  const flow=await firstRunFixture(page);
  flow.identity={bound:false,available:false,code:'INVALID_JSON',error:'飞书授权检查返回的内容无法解析。'};
  let reads=0;
  const privateRequests=[];
  page.on('request',r=>{if (/\/api\/(runtime-logs|feishu-monitor\/(logs|check))/.test(r.url())) privateRequests.push(r.url());});
  await page.route('**/api/feishu-monitor/diagnostics',route=>{
    reads++;
    return route.fulfill({json:{checks:[{operation:'binding_status',at:Date.now(),code:'INVALID_JSON',cliExitCode:0,
      durationMs:218,responseKind:'invalid_json',profile:'PRIVATE',appId:'PRIVATE',message:'PRIVATE'}]}});
  });
  await page.goto('/');
  await start(page);
  const dialog=page.getByRole('dialog');
  await button(dialog,'查看连接诊断').click();
  const panel=page.getByRole('region',{name:'飞书连接诊断'});
  await expect(panel).toContainText('INVALID_JSON');
  await expect(panel).toContainText('退出码 0');
  await expect(panel).not.toContainText('PRIVATE');
  expect(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
  await page.keyboard.press('Escape');
  await button(page,'设置').click();
  await page.getByRole('tab',{name:'平台日志'}).click();
  await expect(panel).toContainText('218 ms');
  await expect(dialog).toHaveCount(0);
  await button(panel,'刷新诊断').click();
  await expect.poll(()=>reads).toBe(3);
  expect(privateRequests).toEqual([]);
  expect(flow.writes).toEqual([]);
  await button(panel,'绑定后查看完整日志').click();
  await expect(dialog.getByRole('alert')).toContainText('无法解析');
});

test('个人授权等待确认保留原二维码，只有再次点击才重试，成功后继续原操作',async({page})=>{
  const flow=await firstRunFixture(page);
  flow.identity={...personal,expiresAt:new Date(Date.now()+600000).toISOString()};
  let confirms=0;
  const release=Promise.withResolvers();
  await page.route('**/api/feishu-binding/complete',async route=>{
    expect(route.request().postDataJSON()).toEqual({flowId:personal.flowId});
    if (++confirms===1) {
      await release.promise;
      return route.fulfill({status:409,json:{code:'FEISHU_CONFIRM_TIMEOUT',error:'确认超时，尚未核实本次授权。'}});
    }
    flow.identity=bound;
    return route.fulfill({json:bound});
  });
  await page.goto('/');
  await start(page);
  const dialog=page.getByRole('dialog');
  await button(dialog,'我已授权').click();
  await expect(dialog.getByRole('status')).toContainText('正在核验');
  await expect(button(dialog,'我已授权')).toBeDisabled();
  release.resolve();
  await expect(dialog.getByRole('alert')).toContainText('确认超时');
  await expect(dialog.getByAltText('绑定飞书授权二维码')).toBeVisible();
  expect(confirms).toBe(1);
  await button(dialog,'再次确认授权').click();
  await expect(composer(page)).toBeVisible();
  expect(confirms).toBe(2);
  expect(flow.writes).toEqual([]);
});

test('旧 CLI 仅在主动绑定后安装兼容版，重查身份后才允许扫码',async({page})=>{
  const flow=await firstRunFixture(page);
  const unsupported='LARK_CLI_INCOMPATIBLE';
  flow.identity={bound:false,available:false,code:unsupported,error:'当前飞书 CLI 不兼容'};
  const release=Promise.withResolvers(), actions=[];
  const identity=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/feishu-binding');
  await page.route('**/api/feishu-cli',async route=>{
    if (route.request().method()==='GET') return route.fulfill({json:{status:'incompatible',code:unsupported,version:'1.0.45',autoInstallEligible:true}});
    actions.push(route.request().postDataJSON());
    await release.promise;
    flow.identity={bound:false,available:true,error:'尚未配置飞书应用，请开始扫码绑定'};
    return route.fulfill({json:{status:'ready',version:'1.0.100'}});
  });
  await page.goto('/'); await identity;
  expect(actions).toEqual([]);
  await button(page,'绑定飞书').click();
  const dialog=page.getByRole('dialog');
  try {
    await expect(dialog.getByRole('status')).toContainText('1.0.45 不兼容');
    await expect(dialog.getByText(/豆包个人账号/)).toHaveCount(0);
    expect(flow.writes).toEqual([]);
  } finally {release.resolve();}
  await expect(qr(page)).toBeVisible();
  expect(actions).toEqual([{}]);
  expect(flow.writes).toEqual([['registration',{refresh:false}]]);
  await expect(dialog.getByText(/豆包个人账号/)).toHaveCount(0);
});

test('兼容版自动安装失败保留可重试入口，网络异常和 CLI 问题均不提示账号受限',async({page})=>{
  const flow=await firstRunFixture(page);
  flow.identity={bound:false,available:false,code:'LARK_CLI_INCOMPATIBLE',error:'当前飞书 CLI 不兼容'};
  let attempts=0;
  await page.route('**/api/feishu-cli',route=>{
    if (route.request().method()==='GET') return route.fulfill({json:{platform:'win32',install:{},status:'incompatible',version:'1.0.45',autoInstallEligible:true}});
    attempts++;
    return route.fulfill({status:503,json:{error:'飞书 CLI 自动安装失败'}});
  });
  await page.goto('/');await start(page);
  const dialog=page.getByRole('dialog');
  await expect(dialog.getByRole('alert')).toContainText('飞书 CLI 自动安装失败');
  await expect(dialog.getByText(/豆包个人账号/)).toHaveCount(0);
  flow.identity={bound:false,available:false,code:'FEISHU_CHECK_NETWORK_ERROR',error:'网络连接失败'};
  await button(dialog,'重新检查绑定').click();
  await expect(dialog.getByRole('alert')).toHaveText('网络连接失败');
  await expect(dialog.getByText(/豆包个人账号/)).toHaveCount(0);
  expect(attempts).toBe(1);
  expect(flow.writes).toEqual([]);
});
