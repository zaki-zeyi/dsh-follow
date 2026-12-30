import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { dataIdentity, startRuntime } from '../server/runtime.mjs';
import { newId, Store } from '../server/store.mjs';
import { connectRuntime, apply } from '../plugin/index.mjs';

function temp(t) { const dir = mkdtempSync(resolve(tmpdir(), 'dsh-research-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; }
test('dsh 插件启动服务、复用同库服务，借用者退出不关闭原服务', async t => {
  const dataDir = temp(t);
  const owner = await connectRuntime({ dataDir, port: 0, mode: 'demo' }); t.after(() => owner.close());
  assert.equal(owner.owned, true);
  const port = Number(new URL(owner.url).port);
  const borrowed = await connectRuntime({ dataDir, port });
  assert.equal(borrowed.owned, false); await borrowed.close();
  const health = await (await fetch(`${owner.url}/api/health`)).json();
  assert.equal(health.application, 'industry-research');
  await assert.rejects(connectRuntime({ dataDir: temp(t), port }), /其他服务或其他调研数据库/);
  await assert.rejects(startRuntime({ dataDir, port: 0, env: { RESEARCH_MODE: 'demo' } }), /数据库已由/);
  await owner.close();
  const restarted = await connectRuntime({ dataDir, port: 0, mode: 'demo' }); await restarted.close();
});
test('插件卸载注销路由并关闭自身服务，初始化期间卸载也不泄漏服务', async t => {
  for (const early of [false, true]) {
    const cleanups = []; let route;
    const ctx = { effect(fn) { cleanups.push(fn()); }, connection: { admit: () => ({ peer: {} }) }, webServer: { register(value) { if (value.path === '/industry-research/status') route = value; return () => { if (route === value) route = null; }; } } };
    const dataDir = temp(t);
    const loaded = apply(ctx, { dataDir, port: 0, mode: 'demo' });
    const status = () => { let body; route.handler({}, { setHeader() {}, end(value) { body = JSON.parse(value); } }); return body; };
    let url;
    if (!early) {
      for (let i = 0; i < 100 && status().state === 'starting'; i++) await new Promise(r => setTimeout(r, 10));
      assert.equal(status().state, 'ready'); url = status().url;
    }
    for (const cleanup of cleanups.reverse()) await cleanup();
    await loaded;
    assert.equal(route, null);
    if (url) await assert.rejects(fetch(`${url}/api/health`));
    const next = await connectRuntime({ dataDir, port: 0, mode: 'demo' }); await next.close();
  }
});
test('插件路由接受新版宿主已验证的会话，并在旧版宿主上要求鉴权', async t => {
  const routes = new Map();
  const cleanups = [];
  let fallbackCalls = 0;
  let legacyAdmission = { rejection: 401 };
  const ctx = {
    effect(fn) { cleanups.push(fn()); },
    webServer: { register(route) { routes.set(route.path, route); } },
    connection: { admit() { fallbackCalls++; return legacyAdmission; } },
  };
  const dataDir = temp(t);
  try {
    await apply(ctx, { dataDir, mode: 'demo' });
    const route = routes.get('/industry-research/status');
    assert.equal(routes.size, 3);
    for (const entry of routes.values()) assert.equal(entry.auth, 'required');
    function request(peer) {
      const res = { statusCode: 200, setHeader() {}, end(body) { this.body = body; } };
      route.handler({}, res, peer);
      return res;
    }
    assert.equal(JSON.parse(request({}).body).state, 'ready');
    assert.equal(fallbackCalls, 0);
    const rejected = request();
    assert.equal(rejected.statusCode, 401);
    assert.equal(rejected.body, undefined);
    legacyAdmission = { peer: {} };
    assert.equal(JSON.parse(request().body).state, 'ready');
    assert.equal(fallbackCalls, 2);
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup?.();
  }
});
test('DSH 直接启动已安装版本，忽略旧更新槽位并保留数据库与日志', async t => {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  for (const selection of ['active', 'pending']) await t.test(selection, async t => {
    const cleanups = [], routes = new Map();
    const ctx = {
      effect(fn) { cleanups.push(fn()); },
      connection: { admit: () => ({ peer: {} }) },
      webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path); } },
      plugin() { assert.fail('The installed plugin must not mount a slot child'); },
      get(key) { assert.notEqual(key, 'pluginManager'); },
    };
    const dataDir = mkdtempSync(resolve(tmpdir(), 'dsh-research-legacy-slot-'));
    const cleanup = async () => { while (cleanups.length) await cleanups.pop()(); };
    t.after(async () => { await cleanup(); rmSync(dataDir, { recursive: true, force: true }); });

    const active = { kind: 'slot', version: '999.0.0', sha256: 'a'.repeat(64) };
    const target = { kind: 'slot', version: '999.0.1', sha256: 'b'.repeat(64) };
    const slots = JSON.stringify({ schema: 1, active, pending: selection === 'pending' ? { target, previous: active } : null });
    const slotState = resolve(dataDir, 'updates', 'slots.json');
    const loadedSlot = resolve(dataDir, 'updates', 'slot-imported');
    const payload = `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(loadedSlot)}, 'unexpected slot import');\n`;
    const slotPaths = [active, target].map(slot => resolve(dataDir, 'updates', 'slots', slot.sha256, 'package', 'plugin'));
    for (const dir of slotPaths) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(resolve(dir, 'payload.mjs'), payload);
    }
    writeFileSync(slotState, slots);
    const dbPath = resolve(dataDir, 'research.sqlite');
    const seed = new Store(dbPath);
    const id = newId(), direction = '旧数据库中的调研任务', draft = '保留的调研草稿';
    const updateSetting = { automatic: true, pending: { version: target.version } };
    try {
      seed.save({ id, direction, draft, status: 'running', stage: 'research', createdAt: new Date().toISOString(),
        publication: { target: 'demo', status: 'pending' }, runs: [{ status: 'running' }] });
      seed.saveSetting('plugin-update', updateSetting);
      seed.runtimeLog('feishu.registration.failed', { code: 'ETIMEDOUT' }, 'error');
    } finally { seed.close(); }

    await apply(ctx, { dataDir, mode: 'demo' });
    assert.deepEqual([...routes.keys()], ['/industry-research/status', '/industry-research/theme.css', '/industry-research/session']);
    let status;
    routes.get('/industry-research/status').handler({}, { setHeader() {}, end(value) { status = JSON.parse(value); } });
    assert.equal(status.state, 'ready');
    assert.equal(status.version, version);
    assert.equal(status.owned, true);
    const health = await (await fetch(`${status.url}/api/health`)).json();
    assert.deepEqual(health, { ok: true, application: 'industry-research', version,
      dataIdentity: dataIdentity(dataDir), transport: 'json', ready: true, state: 'ready' });
    const { task } = await (await fetch(`${status.url}/api/tasks/${id}`)).json();
    assert.equal(task.direction, direction);
    assert.equal(task.draft, draft);
    assert.equal(task.status, 'interrupted', 'normal recovery runs before readiness');
    const { items } = await (await fetch(`${status.url}/api/runtime-logs`)).json();
    assert.ok(items.some(item => item.event === 'feishu.registration.failed' && item.details.code === 'ETIMEDOUT'));
    for (const method of ['GET', 'POST']) {
      assert.equal((await fetch(`${status.url}/api/plugin-update`, { method })).status, 404);
    }

    await cleanup();
    assert.equal(readFileSync(slotState, 'utf8'), slots);
    for (const dir of slotPaths) assert.equal(readFileSync(resolve(dir, 'payload.mjs'), 'utf8'), payload);
    assert.throws(() => readFileSync(loadedSlot), { code: 'ENOENT' });
    const persisted = new Store(dbPath);
    try { assert.deepEqual(persisted.setting('plugin-update'), updateSetting); }
    finally { persisted.close(); }
  });
});
test('PRD6533 宿主侧栏显示资讯追踪平台，保留模块、面板和会话标识', () => {
  let loaded;
  runInNewContext(readFileSync(new URL('../plugin/client.js', import.meta.url), 'utf8'), { window: { __ModuleLoader__: { load(value) { loaded = value; } } } });
  assert.equal(loaded.id, 'dsh-follow');
  const client = loaded.factory(() => ({ createElement(tag, props, ...children) { return { tag, props, children }; } }));
  const rows = []; client.apply({ slots: { inject(_name, fn) { fn(); }, register(options, component) { rows.push({ options, component }); } } });
  const panel = rows.find(r => r.options.name === 'main').options;
  const { options: sidebar, component: renderIcon } = rows.find(r => r.options.name === 'sidebar.panellist');
  assert.equal(panel.key, 'dsh-industry-research');
  assert.equal(sidebar.id, panel.key);
  assert.equal(sidebar.label, '资讯追踪平台');
  const icon = renderIcon({ size: 16 });
  assert.equal(icon.tag, 'svg');
  assert.equal(icon.props.width, 16);
  assert.equal(icon.props.height, 16);
  assert.equal(icon.props['aria-hidden'], true);
  assert.equal(icon.children[0].props.fill, 'currentColor');
  const { style } = icon.props;
  assert.equal(style.filter, 'grayscale(1)');
  assert.match(style.mask, /^url\(data:image\/webp;base64,[A-Za-z0-9+/=]+\) center \/ calc\(100% - 1px\) no-repeat$/);
  assert.equal(style.WebkitMask, style.mask);
  assert.equal(panel.children['industry-research.session'].kind, 'single');
  assert.equal(panel.children['industry-research.session'].scope, 'session');
  assert.equal(panel.children['industry-research.registry-update'].kind, 'single');
  assert.equal(panel.children['industry-research.registry-update'].scope, 'root');
});

test('DSH 插件详情只添加本插件的 GitHub 链接，不增加自研更新入口', () => {
  let loaded;
  runInNewContext(readFileSync(new URL('../plugin/client.js', import.meta.url), 'utf8'), { window: { __ModuleLoader__: { load(value) { loaded = value; } } } });
  const client = loaded.factory(() => ({ createElement(tag, props, ...children) { return {tag, props, children}; } }));
  const slots = [];
  client.apply({ slots: { inject(_name, fn) { fn(); }, register(options, component) { slots.push({options, component}); } } });
  const detail = slots.filter(({options}) => options.name.startsWith('plugins.detail.'));
  assert.equal(detail.length, 1);
  const [{options, component}] = detail;
  assert.equal(options.name, 'plugins.detail.actions');
  for (const name of ['dsh-follow', 'dsh-industry-research', '@zaki-zeyi/dsh-industry-research']) {
    const pkg = {name, rows: [{rowId: 'dsh-industry-research', moduleName: name}]};
    const link = component({subject: {kind: 'bundle', pkg}});
    assert.equal(link.tag, 'a');
    assert.equal(link.children[0], 'GitHub');
    assert.equal(link.props.href, 'https://github.com/zaki-zeyi/dsh-follow');
    assert.equal(link.props.rel, 'noopener noreferrer');
    assert.equal(component({subject: {kind: 'row', pkg}}), null);
  }
  assert.equal(component({subject: {kind: 'bundle', pkg: {name: 'other-plugin', rows: []}}}), null);
  assert.equal(component({subject: {kind: 'item', id: 'dsh-industry-research'}}), null);
});

test('DSH 插件页统一显示包名和工作台鲸鱼图标，介绍仍按语言展示', () => {
  const packageFile = name => JSON.parse(readFileSync(new URL(import.meta.resolve('dsh-follow/' + name)), 'utf8'));
  const manifest = packageFile('package.json');
  const zh = packageFile('locale/zh.json').meta;
  const en = packageFile('locale/en.json').meta;
  assert.equal(manifest.name, 'dsh-follow');
  assert.equal(zh.title, manifest.name);
  assert.equal(en.title, manifest.name);
  assert.equal(manifest.icon, './plugin/icon.svg');
  const icon = readFileSync(new URL('../' + manifest.icon, import.meta.url), 'utf8');
  const logo = readFileSync(new URL('../src/assets/workbench-logo.png', import.meta.url));
  // DSH displays the icon at 36px. Zoom in on the artwork without changing the original PNG.
  assert.ok(icon.includes('viewBox="270 270 714 714"'));
  assert.ok(icon.includes('href="data:image/png;base64,' + logo.toString('base64') + '"'));
  assert.ok(Buffer.byteLength(icon) <= 256 * 1024);
  assert.equal(zh.description, manifest.description);
  assert.match(zh.description, /微信飞书自动推送/);
  assert.match(en.description, /automatic WeChat and Feishu notifications/);
});

test('无端口配置安装后自动启动，不依赖开发项目目录或固定端口', async t => {
  const runtime = await connectRuntime({ dataDir: temp(t), mode: 'demo' });
  try {
    assert.ok(Number(new URL(runtime.url).port) > 0);
    const response = await fetch(`${runtime.url}/api/health`);
    assert.equal(response.status, 200);
  } finally { await runtime.close(); }
});

const workbenchFrame = tree => tree.children.find(child => child?.type === 'iframe');

function embeddedClientFixture({ wait, binding = {}, repair } = {}) {
  let tick;
  let loaded, receive, position = 0, fetches = 0; const hooks = [], effects = [], replies = [], retained = [], released = [];
  const taskId = 'b3490d6c-98ac-4774-9dcb-95ed0cc9e523', frameWindow = { postMessage(value, origin) { replies.push({ value, origin }); } };
  const React = {
    createElement(type, props, ...children) { return { type, props: props ?? {}, children }; },
    useState(initial) { const at = position++; if (!(at in hooks)) hooks[at] = initial?.state === 'starting' ? { state: 'ready', url: 'http://127.0.0.1:4000' } : initial; return [hooks[at], value => { hooks[at] = typeof value === 'function' ? value(hooks[at]) : value; }]; },
    useRef(value) { const at = position++; if (!(at in hooks)) hooks[at] = { current: value }; return hooks[at]; },
    useEffect(fn) { effects.push(fn); },
  };
  const window = { location: { origin: 'http://127.0.0.1:3090', protocol: 'http:' }, __ModuleLoader__: { load(value) { loaded = value; } }, addEventListener(name, fn) { if (name === 'message') receive = fn; }, removeEventListener() {} };
  runInNewContext(readFileSync(new URL('../plugin/client.js', import.meta.url), 'utf8'), { window, Intl, setInterval(fn) { tick = fn; }, clearInterval() {}, fetch: async (path,options) => {
    fetches++;
    if (path === '/industry-research/repair') return repair(options);
    assert.ok(path.startsWith('/industry-research/session?taskId=')); return { ok: true, json: async () => ({ taskId, sessionId: 'host-native-session', direction: '测试方向', reportReady: true, ...binding }) }; }, AbortController });
  const rows = [], client = loaded.factory(() => React);
  client.apply({ sessions: { retain(id, options) { retained.push({ id, source: options.source, conversation: options.facets?.conversation }); return { sessionId: id, ready: wait ?? Promise.resolve(), release() { released.push(id); } }; } }, slots: { inject(_name, fn) { fn(); }, register(options, component) { rows.push({ options, component }); } } });
  const panel = rows.find(x => x.options.name === 'main').component;
  const render = () => { position = 0; effects.length = 0; return panel({ SessionProvider() {}, renderSlot(name) { return name === 'industry-research.session' ? 'native-conversation-factory' : null; } }); };
  workbenchFrame(render()).props.ref.current = { contentWindow: frameWindow }; const dispose = effects[1]();
  const send = (data, origin = 'http://127.0.0.1:4000', source = frameWindow) => receive({ origin, source, data });
  return { taskId, render, send, dispose, poll() { return effects.at(-1)(); }, tick() { return tick(); }, replies, retained, released, get fetches() { return fetches; } };
}

test('PRD1511 内嵌原生会话校验来源并保留工作台，切换报告释放引用而不关闭宿主会话', async () => {
  const f = embeddedClientFixture(), data = { type: 'industry-research:embed-session', taskId: f.taskId, requestId: 'embed-1' };
  await f.send(data, 'https://evil.example'); await f.send(data, undefined, {}); assert.equal(f.fetches, 0);
  await f.send(data);
  assert.deepEqual(f.retained, [{ id: 'host-native-session', source: 'industry-research', conversation: true }]);
  const tree = f.render(), iframe = workbenchFrame(tree), conversation = tree.children.find(child => child?.type === 'section');
  assert.equal(iframe.props.style.display, 'none');
  assert.equal(iframe.props.title, '资讯追踪平台');
  assert.equal(conversation.props['aria-label'], '资讯追踪平台原生对话');
  const breadcrumb = conversation.children[0].children[0];
  assert.equal(breadcrumb.children.find(child => child?.type === 'strong')?.children[0], '资讯追踪平台');
  const buttons = []; const visit = node => { if (!node || typeof node !== 'object') return; if (node.type === 'button') buttons.push(node); for (const child of node.children ?? []) visit(child); }; visit(tree);
  buttons.find(x => x.children[0] === '调研报告').props.onClick();
  assert.equal(f.released.length, 1); assert.equal(workbenchFrame(f.render()).props.style.display, 'block'); assert.equal(f.replies.at(-1).value.type, 'industry-research:show-report');
  f.dispose();
});

test('PRD1511 离开对话时使待加载引用失效，迟到的会话不得覆盖报告页', async () => {
  let ready; const wait = new Promise(r => { ready = r; }), f = embeddedClientFixture({ wait });
  const data = { type: 'industry-research:embed-session', taskId: f.taskId, requestId: 'embed-pending' }, opening = f.send(data);
  await new Promise(r => setTimeout(r, 0)); assert.equal(f.retained.length, 1);
  await f.send({ type: 'industry-research:hide-session', taskId: f.taskId, requestId: data.requestId }); assert.equal(f.released.length, 1, '加载中离开也要立即释放引用'); ready(); await opening;
  assert.equal(f.released.length, 1); assert.equal(workbenchFrame(f.render()).props.style.display, 'block'); assert.equal(f.replies.some(x => x.value.ok === true), false); f.dispose();
});

test('PRD1511 插件卸载只释放客户端会话引用，不发起新的调研或取消宿主Agent', async () => {
  const f = embeddedClientFixture(); await f.send({ type: 'industry-research:embed-session', taskId: f.taskId, requestId: 'embed-dispose' });
  f.dispose(); assert.equal(f.released.length, 1); assert.equal(f.retained.length, 1);
});

test('PRD1567 对话页返回工作台首页并释放引用，保持iframe和宿主会话', async () => {
  const f = embeddedClientFixture(); await f.send({ type: 'industry-research:embed-session', taskId: f.taskId, requestId: 'back-dashboard' });
  const buttons = []; const visit = node => { if (!node || typeof node !== 'object') return; if (node.type === 'button') buttons.push(node); for (const child of node.children ?? []) visit(child); }; visit(f.render());
  const back = buttons.find(x => x.children.includes('返回')); assert.ok(back); back.props.onClick();
  assert.equal(f.replies.at(-1).value.taskId, ''); assert.equal(f.replies.at(-1).value.type, 'industry-research:show-report'); assert.equal(f.released.length, 1); assert.equal(workbenchFrame(f.render()).props.style.display, 'block'); f.dispose();
});

test('原生会话轮询同步失败、重新调研和保存状态，保存后次数不重复增加', async () => {
  const binding = { status: 'failed', runCount: 3, reportReady: false };
  const f = embeddedClientFixture({ binding });
  await f.send({ type: 'industry-research:embed-session', taskId: f.taskId, requestId: 'progress' });
  const text = node => typeof node === 'string' ? node : (node?.children ?? []).map(text).join('');
  assert.match(text(f.render()), /调研失败.*3 次执行/);
  const stop = f.poll();
  Object.assign(binding, { status: 'running', retrying: true, runCount: 4 });
  await f.tick();
  assert.match(text(f.render()), /重新调研中.*4 次执行/);
  Object.assign(binding, { status: 'ready', retrying: false, publicationStatus: 'published' });
  await f.tick();
  assert.match(text(f.render()), /已保存飞书.*4 次执行/);
  stop(); f.dispose();
});

test('启动临时占用限次恢复，权限错误直接返回，失败后释放数据目录锁',async t=>{
  const {retryBusy}=await import('../server/runtime-diagnostics.mjs');
  const startup={retries:0};
  let calls=0;
  const value=await retryBusy(()=>{
    if(!calls++)throw Object.assign(Error('busy'),{code:'EBUSY'});
    return 'ok';
  },startup);
  assert.equal(value,'ok');
  assert.equal(startup.retries,1);
  await assert.rejects(retryBusy(()=>{throw Object.assign(Error('denied'),{code:'EACCES'});},startup),/denied/);
  assert.equal(startup.retries,1);
  const dataDir=temp(t);
  await assert.rejects(startRuntime({dataDir,port:0,env:{RESEARCH_MODE:'native',DO_NOT_TRACK:'1'}}),/原生会话模式/);
  const runtime=await startRuntime({dataDir,port:0,env:{RESEARCH_MODE:'demo'}});
  await runtime.close();
});

test('宿主拒绝可选模型服务访问时仍可加载工作台',async()=>{
  const {supportsWorkbenchModels,WorkbenchModels}=await import('../server/workbench-models.mjs');
  const host={get(){throw Error('undeclared service');},sessionController:{}};
  assert.equal(await supportsWorkbenchModels(host),false);
  const models=new WorkbenchModels({},host,()=>false,true);
  assert.equal(models.enabled,false);
  models.close();
});

test('AI 修复仅响应当前工作台，复用原生对话组件，返回时释放引用并保留原页面', async () => {
  const f = embeddedClientFixture({repair(options) {
    assert.equal(options.method,'POST');
    assert.equal(options.headers['X-Workbench-Repair'],'1');
    assert.deepEqual(JSON.parse(options.body),{requestId:f.taskId,area:'workbench',message:'网络超时'});
    return {ok:true,json:async () => ({sessionId:'helper',repair:true,direction:'让AI修复问题'})};
  }});
  const data = {type:'industry-research:repair',taskId:f.taskId,requestId:f.taskId,area:'workbench',message:'网络超时'};
  await f.send(data,'https://example.invalid');
  await f.send(data,undefined,{});
  await f.send({...data,requestId:'different'});
  assert.equal(f.fetches,0);
  await f.send(data);
  assert.equal(f.replies[0].value.ok,true);
  assert.deepEqual(f.retained,[{id:'helper',source:'industry-research',conversation:true}]);
  const tree = f.render();
  assert.equal(workbenchFrame(tree).props.style.display,'none');
  assert.equal(f.poll(),undefined);
  const nodes = [];
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    nodes.push(node);
    for (const child of node.children ?? []) visit(child);
  }
  visit(tree);
  assert.ok(nodes.some(n => n.type==='h1' && n.children.includes('让AI修复问题')));
  assert.ok(!nodes.some(n => n.type==='nav'));
  const back = nodes.find(n => n.props.className==='rw-back');
  assert.deepEqual(nodes.filter(n=>n.props.className==='rw-back'),[back]);
  assert.equal(nodes.find(n=>n.props.className==='rw-topbar').children[0],back);
  back.props.onClick();
  assert.deepEqual(f.released,['helper']);
  assert.equal(workbenchFrame(f.render()).props.style.display,'block');
  f.dispose();
});

test('修复原报告后进入这份报告的详情并轮询原任务，模型拦截不加载任何会话',async () => {
  let action;
  const f = embeddedClientFixture({repair(options) {
    assert.equal(JSON.parse(options.body).reportTaskId,f.taskId);
    return {ok:true,json:async () => action ? {action} :
      {taskId:f.taskId,sessionId:'original-report',direction:'原任务',cloudOnly:true}};
  }});
  const id = '11111111-1111-4111-8111-111111111111';
  const data = {type:'industry-research:repair',taskId:id,requestId:id,reportTaskId:f.taskId,area:'topic',message:'失败'};
  for (action of ['settings','retry']) {
    await f.send(data);
    assert.equal(f.replies.at(-1).value.action,action);
    assert.equal(f.retained.length,0);
  }
  action = undefined;
  await f.send(data);
  assert.equal(f.retained[0].id,'original-report');
  const tree=f.render();
  assert.equal(workbenchFrame(tree).props.style.display,'none');
  assert.match(JSON.stringify(tree),/原任务/);
  const stop = f.poll();
  await f.tick();
  assert.equal(f.fetches,4);
  stop(); f.dispose();
});

test('工作区故障不向宿主抛错，认证后可单次重连，不泄漏路径或重复启动',async t=>{
  const {mockHost}=await import('./fixtures/fake-native-host.mjs');
  const host=mockHost(), dataDir=mkdtempSync(resolve(tmpdir(),'dsh-reconnect-')), routes=new Map(), cleanups=[];
  host.effect=fn=>cleanups.push(fn());
  host.webServer={register(route){routes.set(route.path,route);return ()=>routes.delete(route.path);}};
  host.connection={admit:()=>({rejection:401})};
  const registry=host.workspaceRegistry, create=registry.create;
  let calls=0;
  registry.create=async(...args)=>{
    if (++calls===1) throw Object.assign(Error('private-path'),{code:'EACCES'});
    return create(...args);
  };
  t.after(async()=>{
    // Windows keeps the database locked until the restarted runtime closes.
    try { for (const dispose of cleanups.reverse()) await dispose?.(); }
    finally { rmSync(dataDir,{recursive:true,force:true}); }
  });
  await assert.doesNotReject(apply(host,{dataDir}));
  const request=(method='GET',authorized=true,headers={'x-workbench-restart':'1'})=>{
    const res={statusCode:200,setHeader(){},end(value){if(value)this.body=JSON.parse(value);}};
    routes.get('/industry-research/status').handler({method,headers},res,authorized?{}:undefined);
    return res;
  };
  const failed=request().body;
  assert.equal(failed.state,'error');
  assert.equal(failed.workspace,true);
  assert.equal(failed.isolated,true);
  assert.doesNotMatch(JSON.stringify(failed),/private-path/);
  assert.equal(request('POST',false).statusCode,401);
  assert.equal(request('POST',true,{}).statusCode,403);
  assert.equal(request().body.state,'error');
  assert.equal(calls,1);
  for(let n=0;n<3;n++) assert.equal(request('POST').body.state,'starting');
  for(let n=0;n<250 && request().body.state==='starting';n++) await new Promise(r=>setTimeout(r,20));
  const ready=request().body;
  assert.equal(ready.state,'ready',ready.message);
  assert.equal(request('POST').body.url,ready.url);
  assert.equal((await (await fetch(ready.url+'/api/health')).json()).ready,true);
  assert.equal(calls,2);
  assert.equal(host.created,0);
});
