import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { createWeChatApi } from '../server/wechat-ilink.mjs';
import { WeChatBinding } from '../server/wechat-binding.mjs';
import { WeChatNotifications } from '../server/wechat-notifications.mjs';
import { Store } from '../server/store.mjs';

const publication = { target: 'feishu', status: 'published', url: 'https://fixture.feishu.cn/docx/ReportA?tracking=private#section' };
const initial = { qrcode: 'temporary-ticket', qrcode_img_content: 'https://liteapp.weixin.qq.com/q/fixture' };
const confirmed = { status: 'confirmed', ilink_bot_id: 'test-bot', ilink_user_id: 'test-owner', bot_token: 'test-secret', baseurl: 'https://ilinkai.weixin.qq.com/' };
async function until(check) {
  for (let tries = 0; tries < 100; tries++) {
    if (check()) return;
    await pause(20);
  }
  assert.fail('Timed out waiting for WeChat state');
}
function fixture(t) {
  const path = mkdtempSync(join(tmpdir(), 'follow-wechat-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test('iLink transport uses trusted HTTPS and sends only a plain owner message', async () => {
  const calls = [];
  const api = createWeChatApi(async (url, options) => {
    calls.push({ url, options });
    return Response.json(url.pathname.endsWith('qrcode_status') ? confirmed : url.pathname.endsWith('get_bot_qrcode') ? initial : {});
  });
  await api.begin();
  assert.equal(calls[0].url.pathname, '/ilink/bot/get_bot_qrcode');
  assert.equal(calls[0].url.searchParams.get('bot_type'), '3');
  assert.equal(calls[0].options.headers.Authorization, undefined);
  await api.login({ base: confirmed.baseurl, ticket: 'A & B', code: '123456' });
  assert.equal(calls[1].url.searchParams.get('qrcode'), 'A & B');
  assert.equal(calls[1].url.searchParams.get('verify_code'), '123456');
  const account = { base: confirmed.baseurl, token: 'test-secret', owner: 'test-owner', context: 'test-context' };
  await api.send(account, 'Example title\nhttps://fixture.feishu.cn/docx/ReportA');
  const { options } = calls[2];
  assert.equal(options.headers.Authorization, 'Bearer test-secret');
  assert.equal(options.redirect, 'error');
  const { msg } = JSON.parse(options.body);
  assert.equal(msg.to_user_id, 'test-owner');
  assert.equal(msg.context_token, 'test-context');
  assert.deepEqual(msg.item_list, [{ type: 1, text_item: { text: 'Example title\nhttps://fixture.feishu.cn/docx/ReportA' } }]);
  await assert.rejects(api.send({ ...account, base: 'https://ilinkai.weixin.qq.com.evil.test/' }, 'title'), /Untrusted/);
  assert.equal(calls.length, 3);
});

test('QR verification activates only after a private message from the scan owner; restores and unbinds', async t => {
  const path = fixture(t), sends = [];
  let ownerMessage = false;
  const api = {
    begin: async () => initial,
    login: async ({ code }) => code === '123456' ? { ...confirmed, ilink_user_name: '小明' } : { status: 'need_verifycode' },
    connect: async () => ({}),
    updates: async () => ({ get_updates_buf: 'cursor', msgs: [
      { message_type: 1, from_user_id: 'other-user', context_token: 'wrong' },
      { message_type: 1, from_user_id: 'test-owner', group_id: 'group', context_token: 'group-token' },
      ...(ownerMessage ? [{ message_type: 1, from_user_id: 'test-owner', context_token: 'owner-context', item_list: [{ text: 'do not store me' }] }] : []),
    ] }),
    send: async (account, text) => sends.push([account.owner, account.context, text]),
  };
  const events=[];
  const binding = new WeChatBinding(path, { api, binding:channel=>(outcome,phase)=>events.push([channel,outcome,phase]) });
  try {
    const { flow } = await binding.begin();
    assert.match(flow.qr, /^data:image\/png;base64,/);
    const { default: qrcode } = await import('qrcode');
    assert.equal(flow.modules, qrcode.create(initial.qrcode_img_content).modules.data.join(''));
    assert.doesNotMatch(JSON.stringify(flow), /temporary-ticket|liteapp/);
    await until(() => binding.status().flow?.state === 'verification');
    assert.equal(binding.status().flow.modules, undefined);
    assert.equal(binding.status().flow.qr, undefined);
    assert.throws(() => binding.verify('wrong-flow', '123456'), /失效/);
    binding.verify(flow.id, '123456');
    await until(() => binding.status().state === 'waiting_message');
    assert.deepEqual(events,[['wechat','success','confirmed']]);
    assert.equal(await binding.send(binding.generation, 'not active'), false);
    await assert.rejects(binding.begin(), /先停用/);
    ownerMessage = true;
    await until(() => binding.status().state === 'ready');
    assert.equal(await binding.send(binding.generation, 'report link'), true);
    assert.deepEqual(sends, [['test-owner', 'owner-context', 'report link']]);
    const config = join(path, 'wechat-binding.json');
    assert.doesNotMatch(readFileSync(config, 'utf8'), /do not store me|other-user|group-token/);
    assert.doesNotMatch(JSON.stringify(binding.status()), /test-owner|test-secret|owner-context/);
    if (process.platform !== 'win32') assert.equal(statSync(config).mode & 0o777, 0o600);
  } finally { await binding.close(); }
  const restarted = new WeChatBinding(path, { api });
  try {
    assert.equal(restarted.generation, binding.generation);
    assert.equal(restarted.status().userName, '小明');
    const { flow } = await restarted.begin(true);
    await until(() => restarted.status().flow?.state === 'verification');
    assert.equal(restarted.generation, binding.generation);
    restarted.verify(flow.id, '123456');
    await until(() => restarted.generation !== binding.generation);
    assert.equal(restarted.canSend(binding.generation), false);
    await until(() => restarted.status().state === 'ready');
    restarted.unbind();
    assert.deepEqual(restarted.status(), { state: 'unbound' });
    assert.equal(await restarted.send(binding.generation, 'wrong account'), false);
    assert.throws(() => readFileSync(join(path, 'wechat-binding.json')), { code: 'ENOENT' });
  } finally { await restarted.close(); }
});

test('only the QR owner can chat, with per-message routes and bounded private context', async t => {
  const path = fixture(t), turns = [], replies = [];
  const msg = (message_id, text, from_user_id = confirmed.ilink_user_id, group_id) => ({
    message_id, message_type: 1, from_user_id, group_id, context_token: `context-${message_id}`,
    item_list: [{ type: 1, text_item: { text } }],
  });
  let aborted = false, active;
  const binding = new WeChatBinding(path, {
    api: {
      begin: async () => initial, login: async () => confirmed, connect: async () => {},
      updates: async () => ({ get_updates_buf: 'chat-cursor', msgs: [msg(1, 'stranger', 'other'), msg(2, 'group', undefined, 'group'),
        msg(3, '你好'), msg(3, 'duplicate'), msg(4, '继续'), msg(5, 'stop')] }),
      send: async (account, text) => { replies.push([account.owner, account.context, text]); },
    },
    async askAgent(text, { history, signal, generation, isCurrent }) {
      turns.push({ text, history, generation });
      if (!isCurrent()) assert.fail('only the live scanned generation can submit input');
      active = isCurrent;
      if (text === 'stop') {
        await pause(60_000, undefined, { signal }).catch(() => { aborted = true; });
        return 'late reply';
      }
      return `回答：${text}`;
    },
  });
  try {
    await binding.begin();
    await until(() => turns.length === 3);
    for (const turn of turns) assert.equal(turn.generation, binding.generation);
    assert.equal(active(), true);
    assert.deepEqual(turns.map(({ text, history }) => ({ text, history })), [
      { text: '你好', history: [] },
      { text: '继续', history: [{ user: '你好', reply: '回答：你好' }] },
      { text: 'stop', history: [{ user: '你好', reply: '回答：你好' }, { user: '继续', reply: '回答：继续' }] },
    ]);
    assert.deepEqual(replies, [['test-owner', 'context-3', '回答：你好'], ['test-owner', 'context-4', '回答：继续']]);
    assert.equal(binding.status().lastDelivery, undefined);
    assert.doesNotMatch(readFileSync(join(path, 'wechat-binding.json'), 'utf8'), /你好|继续|stranger|duplicate/);
    binding.unbind();
    assert.equal(active(), false);
  } finally { await binding.close(); }
  assert.equal(aborted, true);
  assert.equal(replies.length, 2);
});

test('cancelling QR prevents an in-flight confirmation from binding later', async t => {
  let complete;
  const binding = new WeChatBinding(fixture(t), { api: {
    begin: async () => initial,
    login: () => new Promise(resolve => { complete = resolve; }),
  } });
  try {
    const { flow } = await binding.begin();
    assert.deepEqual(binding.cancel(flow.id), { state: 'unbound' });
    complete(confirmed);
    await pause(0);
    assert.equal(binding.generation, undefined);
  } finally { await binding.close(); }
});

test('new published documents send only title and canonical link, reject rebinding and never repeat an uncertain attempt', async t => {
  const path = fixture(t);
  const store = new Store(join(path, 'store.sqlite'));
  const app = { mode: 'default', profile: 'profile', ownerOpenId: 'owner' };
  const service = { store, binding: { applicationSnapshot: () => app } };
  const sent = [];
  const binding = { canSend: generation => generation === 'current', send: async (_, text) => { sent.push(text); return false; } };
  const notices = new WeChatNotifications(service, binding);
  const task = { id: 'task', publication, status: 'ready', direction: '日报\n标题', feishuApp: app, wechatGeneration: 'current', notification: { status: 'sent' } };
  try {
    await notices.report({ ...task, wechatGeneration: 'previous' });
    await notices.report({ ...task, status: 'failed' });
    await notices.report({ ...task, publication: { ...publication, status: 'publishing' } });
    await notices.report({ ...task, publication: { ...publication, url: 'https://fixture.feishu.cn.evil.test/docx/ReportA' } });
    await notices.report({ ...task, feishuApp: { ...app, ownerOpenId: 'previous' } });
    assert.deepEqual(sent, []);
    await Promise.all([notices.report(task), notices.report(task)]);
    const resumed = new WeChatNotifications(service, binding);
    await resumed.report(task);
    assert.deepEqual(sent, ['日报 标题\nhttps://fixture.feishu.cn/docx/ReportA']);
    assert.equal(task.notification.status, 'sent');
    await notices.report({ ...task, id: 'batch', industry: {}, publication: { ...publication, companies: [
      { name: '甲公司', url: 'https://fixture.feishu.cn/docx/ReportA' },
      { name: '乙公司', url: 'https://fixture.feishu.cn/docx/ReportB' },
    ] } });
    await notices.send('current', 'digest:example', '汇总日报 · 2026-01-02', 'https://fixture.feishu.cn/docx/Digest');
    assert.deepEqual(sent.slice(1), [
      '乙公司\nhttps://fixture.feishu.cn/docx/ReportB',
      '汇总日报 · 2026-01-02\nhttps://fixture.feishu.cn/docx/Digest',
    ]);
    const reports = [{ title: '正式逐字稿', url: publication.url }, { title: '会议纪要', url: 'https://fixture.feishu.cn/docx/Minutes' }];
    const retry = { ...task, runs: [{ id: 'new-run' }] };
    await notices.report(retry, reports);
    await notices.report(retry, reports);
    assert.deepEqual(sent.slice(3), [
      '会议纪要\nhttps://fixture.feishu.cn/docx/Minutes',
    ]);
  } finally { store.close(); }
});

test('QR request retries transient failure and polling reconnects on the same ticket', async t => {
  let requests = 0, polls = 0;
  const api = createWeChatApi(async url => {
    if (url.pathname.endsWith('get_bot_qrcode')) {
      if (++requests === 1) return new Response('', { status: 503 });
      return Response.json(initial);
    }
    assert.equal(url.searchParams.get('qrcode'), initial.qrcode);
    if (++polls === 1) throw new TypeError('connection reset');
    return Response.json({ status: 'need_verifycode' });
  });
  const binding = new WeChatBinding(fixture(t), { api });
  try {
    const { flow } = await binding.begin();
    assert.match(flow.qr, /^data:image\/png;base64,/);
    await until(() => binding.status().flow?.state === 'verification');
    assert.equal(binding.status().flow.id, flow.id);
    assert.equal(requests, 2);
    assert.equal(polls, 2);
  } finally { await binding.close(); }
});

test('invalid WeChat QR links fail without exposing the provider payload', async t => {
  const binding = new WeChatBinding(fixture(t), { api: {
    begin: async () => ({ ...initial, qrcode_img_content: 'https://example.com/private-ticket' }),
  } });
  try {
    const { flow } = await binding.begin();
    assert.equal(flow.reason, 'invalid');
    assert.equal(flow.state, 'failed');
    assert.doesNotMatch(JSON.stringify(flow), /ticket/);
  } finally { await binding.close(); }
});

test('PNG failure falls back to a locally rendered SVG', async t => {
  const { default: qrcode } = await import('qrcode');
  t.mock.method(qrcode, 'toDataURL', async () => { throw new Error('encoder unavailable'); });
  const binding = new WeChatBinding(fixture(t), { api: {
    begin: async () => initial,
    login: ({ signal }) => pause(5000, undefined, { signal }),
  } });
  try {
    const { flow } = await binding.begin();
    assert.equal(flow.state, 'waiting');
    assert.match(flow.qr, /^data:image\/svg\+xml;base64,/);
    assert.match(Buffer.from(flow.qr.split(',')[1], 'base64').toString(), /<svg.*<path/);
  } finally { await binding.close(); }
});

test('微信重连和重启不重放同一消息，失效凭证重启后也不会继续轮询', async t=>{
  const path=fixture(t);
  let connects=0, polls=0, asks=0, expired=false;
  const events=[];
  const options={diagnose:name=>events.push(name),askAgent:async()=>{asks++;return 'ok';},api:{
    begin:async()=>initial,login:async()=>confirmed,send:async()=>{},connect:async()=>{connects++;},
    updates:async()=>{
      polls++;
      if (polls===1) throw new Error('offline');
      if (expired) throw Object.assign(new Error(),{expired:true});
      return {msgs:[{message_id:'raw-secret-id',message_type:1,from_user_id:confirmed.ilink_user_id,
        context_token:'route',item_list:[{type:1,text_item:{text:'private text'}}]}]};
    },
  }};
  let binding=new WeChatBinding(path,options);
  try {
    await binding.begin();
    await until(()=>asks===1);
    assert.equal(connects,2);
    assert.ok(events.includes('wechat.restored'));
    await binding.close();
    assert.doesNotMatch(readFileSync(join(path,'wechat-binding.json'),'utf8'),/raw-secret-id|private text/);
    binding=new WeChatBinding(path,options);
    await until(()=>polls>=3);
    expired=true;
    await until(()=>binding.status().state==='expired');
    assert.equal(asks,1);
    await binding.close();
    const before=connects;
    binding=new WeChatBinding(path,options);
    assert.equal(binding.status().state,'expired');
    assert.equal(connects,before);
    assert.equal(await binding.send(binding.generation,'test'),false);
  } finally {await binding.close();}
});

function deliveryFixture(t, send) {
  const store = new Store(':memory:');
  t.after(()=>store.close());
  const task = {id:'daily',createdAt:'2026-12-15',status:'ready',publication,direction:'当日日报',
    notification:{status:'sent'},wechatGeneration:'original'};
  store.save(task);
  let time = 0;
  const binding = { generation:'original', online:true, canSend(id){ return this.online && this.generation===id; }, send };
  const service = {store};
  const open = () => new WeChatNotifications(service,binding,()=>time);
  const api = open();
  return { store, task, binding, service, open, api, tick:ms=>{time+=ms;}, status:()=>api.statuses([publication.url])[0] };
}

test('微信明确拒收时按退避时间重试三次，跨重启去重且保留飞书状态', async t=>{
  let count = 0;
  const {api,task,tick,status,open,store} = deliveryFixture(t,async()=>{
    count++;
    throw Object.assign(new Error('private'),{rejected:true,ret:-1,errcode:12345,httpStatus:200});
  });
  await api.report(task);
  assert.equal(status().wechat,'retrying');
  assert.equal(status().feishu,'sent');
  assert.equal(status().code,12345);
  const resumed = open();
  for (const delay of [30000,120000,600000]) {
    const before=count;
    tick(delay-1);
    await resumed.recover();
    assert.equal(count,before);
    tick(1);
    await Promise.all([resumed.recover(),api.recover()]);
    assert.equal(count,before+1);
  }
  tick(3600000);
  await resumed.recover();
  assert.equal(count,4);
  assert.equal(status().wechat,'failed');
  const log=JSON.parse(store.db.prepare('SELECT details FROM runtime_logs LIMIT 1').get().details);
  assert.deepEqual([log.ret,log.errcode,log.httpStatus],[-1,12345,200]);
  assert.doesNotMatch(JSON.stringify(log),/private|feishu.cn|日报/);
});

test('离线登记，恢复后只补发一次，切换微信后不投递历史报告',async t=>{
  let count=0;
  const {task,binding,api,status} = deliveryFixture(t,async()=>{count++;return true;});
  binding.online=false;
  api.start();
  t.after(()=>api.close());
  await api.report(task);
  assert.equal(status().wechat,'pending');
  binding.generation='other'; binding.online=true;
  await api.recover();
  assert.equal(count,0);
  binding.generation='original';
  binding.onReady();
  await until(()=>status().wechat==='sent');
  await api.recover();
  assert.equal(count,1);
});

test('网络超时或旧版仅有尝试标记时等待人工核对，过时的核对请求不能重复发送',async t=>{
  let count=0;
  const {store,task,api,status,tick,open} = deliveryFixture(t,async()=>{
    if (++count===1) throw new DOMException('private','TimeoutError');
    return true;
  });
  await api.report(task);
  assert.equal(status().wechat,'unknown');
  tick(3600000);
  await open().recover();
  assert.equal(count,1);
  const key=store.db.prepare("SELECT key FROM settings WHERE key GLOB 'wechat-attempt:*'").get().key;
  store.saveSetting(key,{attemptedAt:'2026-12-15T00:00:00Z'});
  const {version,link}=status();
  assert.equal(status().wechat,'unknown');
  await assert.rejects(api.review('https://fixture.feishu.cn/docx/B',version,'resend'));
  await api.review(link,version,'resend');
  await assert.rejects(api.review(link,version,'resend'));
  assert.equal(status().wechat,'sent');
  store.saveSetting(key,{attemptedAt:'2026-12-15T01:00:00Z'});
  await api.review(link,status().version,'received');
  assert.equal(status().wechat,'confirmed');
  assert.equal(count,2);
});

test('汇总日报离线时入队，连接恢复后按当前归档核对链接',async t=>{
  const sent=[];
  const {api,service,binding,status}=deliveryFixture(t,async(_,text)=>{sent.push(text);return true;});
  const day={url:publication.url,sent:true,wechatGeneration:'original'};
  service.topicDigest={context:()=>({scope:'current'}),days:()=>({'2026-12-15':day}),assertCurrent(){}};
  binding.online=false;
  await api.send('original','digest:current:2026-12-15','汇总日报',publication.url);
  binding.online=true;
  await api.recover();
  assert.equal(status().wechat,'sent');
  assert.deepEqual(sent,['汇总日报 · 2026-12-15\nhttps://fixture.feishu.cn/docx/ReportA']);
});

test('微信响应只提取数值错误码，网关错误和畸形回执不作为明确拒收',async()=>{
  const send=(data,status)=>createWeChatApi(async()=>Response.json(data,{status})).send({base:confirmed.baseurl},'test');
  await assert.rejects(send({ret:-1,errcode:'456',errmsg:'private'},200),error=>
    error.rejected && error.ret===-1 && error.errcode===456 && !JSON.stringify(error).includes('private'));
  await assert.rejects(send({ret:-1},503),error=>!error.rejected && error.httpStatus===503);
  await assert.rejects(send({ret:'private'},200),error=>!error.rejected && !JSON.stringify(error).includes('private'));
  await assert.rejects(send({},429),error=>error.rejected && error.httpStatus===429);
});

test('离线期间被删除或更换飞书账号的报告不补发',async t=>{
  const {store,task,binding,service,api}=deliveryFixture(t,async()=>assert.fail('unexpected delivery'));
  let app={profile:'current',ownerOpenId:'a'};
  service.binding={applicationSnapshot:()=>app};
  task.feishuApp=app;
  store.save(task);
  binding.online=false;
  await api.report(task);
  binding.online=true;
  app={...app,ownerOpenId:'b'};
  await api.recover();
  app=task.feishuApp;
  store.db.prepare('DELETE FROM tasks WHERE id=?').run(task.id);
  await api.recover();
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM runtime_logs').get().n,0);
});

test('旧任务没有绑定快照和尝试记录，需人工确认当前微信，换绑后旧确认失效',async t=>{
  const recipients=[];
  const {task,binding,store,api,status,open}=deliveryFixture(t,async(id)=>{recipients.push(id);return true;});
  delete task.wechatGeneration;
  store.save(task);
  await api.report(task);
  await api.recover();
  assert.deepEqual(recipients,[]);
  const first=status();
  assert.equal(first.wechat,'missing');
  assert.equal(first.feishu,'sent');
  binding.generation='new';
  await assert.rejects(api.review(first.link,first.version,'resend'));
  const current=status();
  await assert.rejects(api.review(current.link,current.version,'received'));
  await api.review(current.link,current.version,'resend');
  assert.equal(status().wechat,'sent');
  binding.generation='later';
  await open().recover();
  assert.equal(status().wechat,'sent');
  await assert.rejects(api.review(current.link,current.version,'resend'));
  assert.deepEqual(recipients,['new']);
  assert.equal(store.get(task.id).wechatGeneration,undefined);
});

test('原二维码编码器完全不可用时，独立编码结果可扫码还原微信链接', async t => {
  const { default: qrcode } = await import('qrcode');
  const { default: decode } = await import('jsqr');
  for (const method of ['create', 'toDataURL', 'toString']) {
    t.mock.method(qrcode, method, () => { throw new Error('encoder unavailable'); });
  }
  let requests = 0;
  const binding = new WeChatBinding(fixture(t), { api: {
    begin: async () => { requests++; return initial; },
    login: ({ signal }) => pause(5000, undefined, { signal }),
  } });
  try {
    const { flow } = await binding.begin();
    assert.equal(flow.state, 'waiting');
    assert.equal(flow.qr, undefined);
    const size = Math.sqrt(flow.modules.length), scale = 5, width = (size + 8) * scale;
    const pixels = new Uint8ClampedArray(width * width * 4).fill(255);
    for (let y = 0; y < size * scale; y++) {
      for (let x = 0; x < size * scale; x++) {
        if (flow.modules[Math.floor(y / scale) * size + Math.floor(x / scale)] !== '1') continue;
        const offset = ((y + 4 * scale) * width + x + 4 * scale) * 4;
        pixels.fill(0, offset, offset + 3);
      }
    }
    assert.equal(decode(pixels, width, width)?.data, initial.qrcode_img_content);
    assert.equal(requests, 1);
    assert.doesNotMatch(JSON.stringify(flow), /temporary-ticket|liteapp/);
  } finally { await binding.close(); }
});

test('微信连续长轮询超时主动检查，探测失败后恢复且不重复绑定', async t => {
  let connects = 0, polls = 0;
  const log = [];
  const binding = new WeChatBinding(fixture(t), { record: e => log.push(e), api: {
    begin: async () => initial, login: async () => confirmed,
    connect: async () => { if (++connects === 2) throw new Error('private'); },
    updates: async (_, signal) => {
      if (++polls <= 3) throw new DOMException('idle', 'TimeoutError');
      return pause(5000, {}, { signal });
    },
  } });
  try {
    await binding.begin();
    await until(() => binding.status().connection?.state === 'reconnecting');
    const generation = binding.generation;
    assert.equal(polls, 3);
    assert.equal(log.length, 1);
    await until(() => binding.status().connection?.state === 'connected');
    assert.equal(binding.generation, generation);
    assert.equal(binding.status().state, 'waiting_message');
    assert.equal(log[1].status, 'restored');
    assert.ok(log[1].durationMs > 0);
    assert.doesNotMatch(JSON.stringify(log), /private/);
    assert.equal(binding.unbind().connection, undefined);
  } finally { await binding.close(); }
});

test('微信 -2 等待原绑定用户任意私聊，忽略群聊、其他用户和重复回复，跨重启只补发一次',async t=>{
  const path=fixture(t), store=new Store(':memory:'), contexts=[];
  const msg=(message_id,overrides={})=>({message_id,message_type:1,from_user_id:'test-owner',context_token:'context-'+message_id,...overrides});
  let messages=[msg(1)], polls=0;
  const api={begin:async()=>initial,login:async()=>confirmed,connect:async()=>{},
    updates:async()=>{polls++;return {msgs:messages};},
    send:async account=>{
      contexts.push(account.context);
      if(contexts.length<=2)throw Object.assign(new Error('quota'),{rejected:true,ret:-2,httpStatus:200});
    }};
  let binding=new WeChatBinding(path,{api});
  let notices=new WeChatNotifications({store},binding);
  t.after(async()=>{await binding.close();await notices.close();store.close();});
  notices.start();
  await binding.begin();
  await until(()=>binding.status().state==='ready');
  const task={id:'daily',createdAt:'2026-12-15',status:'ready',publication,direction:'日报',wechatGeneration:binding.generation};
  store.save(task);
  await notices.report(task);
  const status=()=>notices.statuses([publication.url])[0];
  assert.equal(status().awaitingReply,true);
  assert.deepEqual(notices.pendingSummary(),{pending:1,waitingReply:1});
  assert.ok(binding.replyAt>0);
  assert.equal(status().wechat,'failed');
  messages=[msg(2,{from_user_id:'other'}),msg(3,{group_id:'group'}),msg(1)];
  const before=polls;
  await until(()=>polls>before);
  assert.deepEqual(contexts,['context-1']);
  messages=[msg(4,{item_list:[{type:2}]})];
  await until(()=>contexts.length===2);
  await binding.close();await notices.close();
  const prev=polls;
  binding=new WeChatBinding(path,{api});
  notices=new WeChatNotifications({store},binding);notices.start();
  await until(()=>polls>prev);
  await notices.recover();
  assert.deepEqual(contexts,['context-1','context-4']);
  messages=[msg(5)];
  await until(()=>status().wechat==='sent');
  assert.equal(status().awaitingReply,undefined);
  assert.equal(notices.pendingSummary(),undefined);
  assert.deepEqual(contexts,['context-1','context-4','context-5']);
});

test('微信仅补发当前绑定被 -2 拒绝的历史推送，确认收到、发出结果不明及其他失败均跳过',async t=>{
  const sends=[];
  const {api,task,store,binding,open}=deliveryFixture(t,async(_,text)=>{sends.push(text);return true;});
  const rejected={code:'rejected',ret:-2,status:'failed'};
  for(const [i,row] of [rejected,{...rejected,status:'retrying',retryAt:30000},{...rejected,status:'confirmed'},
    {...rejected,status:'unknown'},{...rejected,errcode:12345},{...rejected,code:'expired'},rejected].entries()){
    const current={...task,id:'task'+i,direction:'报告'+i,publication:{...publication,url:'https://fixture.feishu.cn/docx/Doc'+i},
      wechatGeneration:i===6?'other':'original'};
    store.save(current);
    const {createHash}=await import('node:crypto');
    const key='wechat-attempt:'+createHash('sha256').update(JSON.stringify([current.wechatGeneration,'report',current.publication.url])).digest('hex');
    store.saveSetting(key,{...row,attempt:3,version:'v'+i});
  }
  await api.recover();
  assert.equal(sends.length,0);
  assert.deepEqual(api.pendingSummary(),{pending:2,waitingReply:2});
  binding.replyId='first';
  await Promise.all([api.recover(),open().recover()]);
  binding.replyId='second';
  await api.recover();
  assert.deepEqual(sends.map(s=>s.split('\n')[0]).sort(),['报告0','报告1']);
});

test('微信短时断线快速重试，持续断线随机错峰且最长不超过五分钟',async()=>{
  const {reconnectDelay}=await import('../server/wechat-binding.mjs');
  assert.deepEqual([1,2,3,8,9,100].map(n=>reconnectDelay(n,()=>0)),[1000,2000,4000,128000,240000,240000]);
  assert.equal(reconnectDelay(99,()=>1),300000);
});

test('微信重试期间未连接或凭据过期不扣次数，重启恢复后按原进度退避',async t=>{
  let error={rejected:true};
  const {api,task,tick,status,open,binding}=deliveryFixture(t,async()=>{
    if(error)throw error;
    return true;
  });
  await api.report(task);
  tick(30_000);
  for (const problem of [{notConnected:true},{rejected:true,expired:true}]) {
    error=problem;
    await open().recover();
    assert.equal(status().wechat,'pending');
    assert.equal(status().wechatDetail.retryCount,0);
    assert.equal(status().wechatDetail.paused,problem.expired?'authorization':'network');
  }
  binding.online=false;
  await open().recover();
  binding.online=true;
  error={rejected:true};
  await open().recover();
  assert.equal(status().wechatDetail.retryCount,1);
  assert.equal(status().wechatDetail.retryAt,150000);
  tick(120_000);
  error=null;
  await open().recover();
  assert.equal(status().wechat,'sent');
  assert.equal(status().wechatDetail.retryCount,2);
});

test('微信过期后仅原账号原机器人可续接，需收到新的私聊',async t=>{
  const path=fixture(t);
  let current=confirmed;
  const api={begin:async()=>initial,login:async()=>current,connect:async()=>{},
    updates:async()=>({msgs:[{message_type:1,from_user_id:current.ilink_user_id,context_token:'inbox'}]}),
    send:async()=>{throw {expired:true,rejected:true};}};
  const binding=new WeChatBinding(path,{api});
  t.after(()=>binding.close());
  await binding.begin();
  await until(()=>binding.status().state==='ready');
  const original=binding.generation;
  for (const next of [confirmed,{...confirmed,ilink_user_id:'other'}]) {
    await binding.send(original,'test');
    assert.equal(binding.status().state,'expired');
    current=next;
    await binding.begin(true);
    await until(()=>binding.status().state==='ready');
    assert.equal(binding.generation===original,next===confirmed);
  }
});

test('微信等待当前会话结束再回复，重复消息不执行，追问按原消息顺序进入会话', async () => {
  const { WeChatChat } = await import('../server/wechat-chat.mjs');
  const started = Promise.withResolvers(), done = Promise.withResolvers(), sends = [], asks = [];
  const chat = new WeChatChat(async (text, options) => {
    assert.ok(!('defer' in options));
    asks.push(text);
    started.resolve();
    return text === '其他的呢？' ? done.promise : '这是新问题的答复';
  }, async (context, text) => { sends.push({ context, text }); return true; }, new AbortController().signal);
  const receive = (id, text) => chat.receive({ message_id: id, item_list: [{ type: 1, text_item: { text } }] }, id);
  receive('a', '其他的呢？');
  receive('a', '其他的呢？');
  receive('b', '怎样了');
  await started.promise;
  assert.deepEqual(asks, ['其他的呢？']);
  assert.deepEqual(sends, []);
  done.resolve('计划全部保存');
  await chat.settle();
  assert.deepEqual(sends, [{ context: 'a', text: '计划全部保存' }, { context: 'b', text: '这是新问题的答复' }]);
});

test('无私聊上下文时只投递到扫码用户，省略会话字段，空响应不能算成功',async()=>{
  let response={ret:0}, requests=[];
  const transport=createWeChatApi(async(url,options)=>{
    requests.push(JSON.parse(options.body).msg);
    return Response.json(response);
  });
  const account={base:confirmed.baseurl,owner:'owner',token:'secret',context:''};
  await transport.send(account,'report');
  assert.equal(requests[0].to_user_id,'owner');
  assert.equal(Object.hasOwn(requests[0],'context_token'),false);
  response={};
  await assert.rejects(transport.send(account,'report'),/Unconfirmed/);
  response={errcode:-2};
  await assert.rejects(transport.send(account,'report'),{rejected:true,errcode:-2});
});

test('微信首次直发先连接，无需提前私聊，明确拒收才暂停，重启后由原账号回复补发',async t=>{
  const path=fixture(t),store=new Store(':memory:'),sends=[],waits=[];
  let msgs=[],unblock;
  const connected=new Promise(resolve=>{unblock=resolve;});
  const api={begin:async()=>initial,login:async()=>confirmed,connect:()=>connected,
    updates:async()=>({msgs}),send:async(account,text)=>{
      sends.push([account.owner,account.context,text.split('\n')[0]]);
      if(sends.length===2) throw Object.assign(Error('reply'),{rejected:true,ret:-2});
      return {ret:0};
    }};
  let binding=new WeChatBinding(path,{api}),notices=new WeChatNotifications({store},binding);
  t.after(async()=>{await binding.close();await notices.close();store.close();});
  notices.start();
  await binding.begin();
  await until(()=>!!binding.generation);
  const task=i=>({id:'first'+i,createdAt:'2026-12-15',status:'ready',wechatGeneration:binding.generation,
    publication:{...publication,url:'https://fixture.feishu.cn/docx/Doc'+i},direction:'通知'+i});
  for(const i of [1,2,3])store.save(task(i));
  await notices.report(task(1));
  assert.equal(sends.length,0);
  unblock();
  await until(()=>notices.statuses([task(1).publication.url])[0].wechat==='sent');
  assert.equal(binding.status().state,'waiting_message');
  assert.equal(binding.canSend(binding.generation),false);
  assert.equal(binding.canSend('different',true),false);
  store.telemetry={retryStatus:(channel,id,task,detail)=>{if(detail.state==='reply') waits.push(detail.replyReason);},
    runtime(){},task(){},close(){}};
  await notices.report(task(2));
  await notices.report(task(3));
  assert.deepEqual(waits,['current_rejected','prior_rejection']);
  assert.deepEqual(sends,[['test-owner','','通知1'],['test-owner','','通知2']]);
  assert.deepEqual(notices.pendingSummary(),{pending:2,waitingReply:2});
  await binding.close();await notices.close();
  binding=new WeChatBinding(path,{api});
  notices=new WeChatNotifications({store},binding);notices.start();
  await until(()=>binding.status().state==='waiting_message');
  await notices.recover();
  assert.equal(sends.length,2);
  msgs=[{message_id:9,message_type:1,from_user_id:'test-owner',context_token:'new-context'}];
  await until(()=>!notices.pendingSummary());
  await notices.recover();
  assert.equal(sends.length,4);
  assert.deepEqual(sends.slice(2).map(s=>s[2]).sort(),['通知2','通知3']);
  assert.ok(sends.slice(2).every(s=>s[0]==='test-owner'&&s[1]==='new-context'));
});

test('私聊引导按绑定去重，跳过允许直发，明确拒绝后改用等待回复提示',t=>{
  const store=new Store(':memory:');
  t.after(()=>store.close());
  const calls=[];
  store.telemetry={close(){},wechatGuide:(_,action)=>calls.push(action)};
  const binding={generation:'first',hasContext:false,status:()=>({state:'waiting_message'}),canSend:()=>true};
  const notices=new WeChatNotifications({store},binding);
  assert.equal(notices.showGuide(),true);
  for(const action of ['shown','shown','skipped','skipped','activated']) notices.guide(action);
  assert.equal(notices.showGuide(),false);
  assert.equal(notices.canDeliver('first'),true);
  binding.hasContext=true;
  notices.guide('activated');notices.guide('activated');
  assert.deepEqual(calls,['shown','skipped','activated']);
  binding.generation='next';binding.hasContext=false;
  assert.equal(notices.showGuide(),true);
  store.saveSetting('wechat-blocked-reply:next','no-context');
  assert.equal(notices.showGuide(),false);
});

test('扫码展示只关联当前流程，取消入口和扫码进度传入一次终态', async t=>{
  let resolveLogin;
  const outcomes=[];
  const binding=new WeChatBinding(fixture(t),{binding:()=> (...args)=>outcomes.push(args),api:{
    begin:async()=>initial,login:()=>new Promise(resolve=>{resolveLogin=resolve;})}});
  try {
    const {flow}=await binding.begin();
    binding.recordQrRender('other','failed');
    binding.recordQrRender(flow.id,'image');
    binding.recordQrRender(flow.id,'failed');
    resolveLogin({status:'scaned'});
    await until(()=>binding.status().flow.state==='scanned');
    binding.cancel(flow.id,'dialog_close');
    binding.cancel(flow.id,'cancel_scan');
    assert.equal(outcomes.length,1);
    assert.equal(outcomes[0][0],'cancelled');
    const [,phase,detail]=outcomes[0];
    assert.equal(detail.lastState,'scanned');
    assert.ok(detail.qrVisibleMs>=0 && flow.remainingSeconds>0);
    assert.deepEqual([phase,detail.step,detail.render,detail.scanned,detail.cancelSource],
      ['authorization','login_confirm','image',true,'dialog_close']);
  } finally { await binding.close(); }
});

test('微信请求中断、响应正文异常和回执缺失均需核实，不能盲目补发',async t=>{
  for (const [response,stage,ackState] of [
    [()=>Promise.reject(new DOMException('private','TimeoutError')),'request','timeout'],
    [()=>new Response('private',{status:200}),'response_body','invalid_json'],
    [()=>({ok:true,status:200,json:async()=>{throw new Error('private');}}),'response_body','body_interrupted'],
    [()=>Response.json({}, {status:503}),'http_response','unconfirmed'],
    [()=>Response.json({}),'ack_check','missing_code'],
  ]) {
    let requests=0;
    const client=createWeChatApi(async()=>{requests++;return response();});
    const {store,api,task,status,tick}=deliveryFixture(t,async()=>client.send({base:confirmed.baseurl,token:'private',owner:'private'},'private'));
    const events=[];
    store.telemetry={push:(_ch,_ok,_id,_task,details)=>events.push(details),runtime(){},close(){}};
    await api.report(task);
    assert.equal(status().wechat,'unknown');
    assert.deepEqual([events[0].stage,events[0].ackState],[stage,ackState]);
    if (ackState==='timeout') assert.equal(events[0].networkCode,'ETIMEDOUT');
    if (ackState==='invalid_json') assert.deepEqual([events[0].responseType,events[0].parseState],['text','invalid_json']);
    if (ackState==='missing_code') assert.deepEqual([events[0].responseType,events[0].parseState],['json','parsed']);
    assert.doesNotMatch(JSON.stringify(events),/private/);
    tick(3600000);
    await api.recover();
    assert.equal(requests,1);
  }
});

test('回执抵达时监听已关闭，保留原发送的明确成功结果，不能误用新账号',async t=>{
  const path=fixture(t);
  let resolve;
  const pending=new Promise(done=>{resolve=done;});
  const api={begin:async()=>initial,login:async()=>confirmed,connect:async()=>({}),
    updates:async()=>({msgs:[]}),send:()=>pending};
  const binding=new WeChatBinding(path,{api});
  t.after(()=>binding.close());
  await binding.begin();
  await until(()=>binding.status().state==='waiting_message');
  const old=binding.generation;
  const sent=binding.send(old,'report',undefined,{directReport:true});
  binding.unbind();
  resolve({ret:0});
  assert.equal(await sent,true);
  assert.equal(binding.canSend(old,true),false);
  assert.equal(binding.status().state,'unbound');
});

test('同一条微信私聊触发多份补发，中途断线后续传剩余报告',async t=>{
  const sends=[];
  const {api,task,store,binding}=deliveryFixture(t,async(_,text)=>{
    if (!binding.replyId) throw Object.assign(Error('reply'),{rejected:true,ret:-2});
    sends.push(text);
    if (sends.length===1) binding.online=false;
    return true;
  });
  const other={...task,id:'other',publication:{...publication,url:'https://fixture.feishu.cn/docx/Other'}};
  store.save(other);
  await Promise.all([api.report(task),api.report(other)]);
  assert.deepEqual(api.pendingSummary(),{pending:2,waitingReply:2});
  binding.replyId='reply';
  await api.recover();
  assert.equal(sends.length,1);
  binding.online=true;
  await api.recover();
  await api.recover();
  assert.equal(sends.length,2);
  assert.equal(new Set(sends).size,2);
  assert.equal(api.pendingSummary(),undefined);
});

test('微信首次探测被拒时，并发排队的报告仅登记一次等待回复',async t=>{
  const waits=[];
  const {api,task,store,binding,open}=deliveryFixture(t,async()=>{
    throw Object.assign(Error('reply'),{rejected:true,ret:-2});
  });
  binding.hasContext=false;
  const other={...task,id:'other',publication:{...publication,url:'https://fixture.feishu.cn/docx/Other'}};
  store.save(other);
  store.telemetry={close(){},runtime(){},retryStatus:(_,key,source,detail)=>waits.push([source.id,detail.replyReason,detail.pending])};
  await Promise.all([api.report(task),api.report(other)]);
  await open().recover();
  assert.deepEqual(waits,[[task.id,'current_rejected',2],[other.id,'prior_rejection',2]]);
  assert.equal([...api.records()].find(r=>r.task.id==='other').row.paused,'reply');
});

test('微信积压按原账号统计，授权过期优先，重启后保留等待时长与补发触发原因',async t=>{
  const rows=[];
  const {api,task,store,binding,tick,open}=deliveryFixture(t,async()=>true);
  binding.online=false;
  binding.status=()=>({state:binding.online?'ready':'expired'});
  store.telemetry={runtime(){},retryStatus:(_channel,_id,_task,row)=>rows.push(row)};
  await api.report(task);
  tick(126000);
  const next=open();
  assert.deepEqual(next.pendingSummary(true),{pending:1,waitingReply:0,waitingAuthorization:1,oldestMinutes:2});
  binding.online=true;
  await next.recover('connected');
  assert.equal(next.pendingSummary(),undefined);
  assert.equal(rows[0].state,'authorization');
  assert.deepEqual([rows.at(-1).state,rows.at(-1).queueMs,rows.at(-1).recoveryTrigger],['success',126000,'connected']);
  store.telemetry=undefined;
});

test('私聊恢复先重试实际被拒的报告，区分排队和再次拒收，不重复直发',async t=>{
  const sent=[],push=[];
  const {api,task,store,binding,tick}=deliveryFixture(t,async(_,text)=>{
    sent.push(text.split('\n')[0]);
    if (sent.length<=2) throw Object.assign(Error('private'),{rejected:true,ret:-2});
    return true;
  });
  binding.hasContext=false;
  const other={...task,id:'other',direction:'后续报告',createdAt:'2026-12-16',
    publication:{...publication,url:'https://fixture.feishu.cn/docx/Other'}};
  store.save(other);
  store.telemetry={close(){},runtime(){},push:(_c,_sent,_key,_t,d)=>push.push(d)};
  await api.report(task);
  tick(1000);
  await api.report(other);
  assert.equal(api.pendingSummary(true).rejectedCount,1);
  assert.equal(api.pendingSummary(true).waitingReply,2);
  assert.equal(push[0].rejectionContext,'direct');
  binding.hasContext=true;
  binding.replyId='first';
  assert.equal(api.pendingSummary(true).waitingReply,0);
  await api.recover('reply');
  await api.recover('timer');
  assert.deepEqual(sent,[task.direction,task.direction]);
  assert.equal(push[1].rejectionContext,'with_context');
  assert.equal(push[1].afterReply,true);
  binding.replyId='second';
  await api.recover('reply');
  assert.deepEqual(sent.slice(2),[task.direction,other.direction]);
  assert.equal(api.pendingSummary(),undefined);
});

test('证书失败延长重连间隔，普通网络抖动维持快速恢复',async()=>{
  const {reconnectDelay}=await import('../server/wechat-binding.mjs');
  const tls={cause:{code:'SELF_SIGNED_CERT_IN_CHAIN'}};
  assert.equal(reconnectDelay(1,()=>0,tls),30000);
  assert.equal(reconnectDelay(100,()=>1,tls),300000);
  assert.equal(reconnectDelay(1,()=>0,{cause:{code:'ENOTFOUND'}}),1000);
});

test('已有私聊时六条并发报告也逐条发送，拒收后暂停，换回复后继续且不重复成功项',async t=>{
  const sent=[],metrics=[];
  let active=0,peak=0;
  const {api,task,store,binding}=deliveryFixture(t,async(_,message)=>{
    peak=Math.max(peak,++active);
    sent.push(message);
    await pause(1);
    active--;
    if (sent.length===2) throw Object.assign(Error('rejected'),{rejected:true,ret:-2});
    return true;
  });
  binding.hasContext=true;
  binding.replyId='old';
  const tasks=Array.from({length:6},(_,i)=>({...task,id:'item'+i,
    publication:{...publication,url:'https://fixture.feishu.cn/docx/Batch'+i}}));
  for (const item of tasks) store.save(item);
  store.telemetry={close(){},runtime(){},push:(_c,_ok,_key,_task,details)=>metrics.push(details.priorSent)};
  await Promise.all(tasks.map(item=>api.report(item)));
  await until(()=>api.awaitingReply('original') && !api.recovery);
  assert.equal(peak,1);
  assert.equal(sent.length,2);
  assert.deepEqual(metrics,[0,1]);
  assert.equal(api.pendingSummary(true).waitingReply,5);
  await api.recover();
  assert.equal(sent.length,2);
  binding.replyId='new';
  await api.recover('reply');
  assert.equal(sent[2],sent[1]);
  assert.equal(sent.length,7);
  assert.equal(new Set(sent).size,6);
  assert.equal(metrics[2],0);
  assert.equal(api.pendingSummary(),undefined);
});
