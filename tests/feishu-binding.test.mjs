import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { dirname, resolve, isAbsolute } from 'node:path';
import { FeishuBinding, requiredScopes, optionalScopes } from '../server/feishu-binding.mjs';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGQAAAABJRU5ErkJggg==','base64');
const status = (bound, scope = requiredScopes.join(' ')) => ({ identities: { bot: { status: 'ready', available: true, verified: true, appName: '行研工作台助手' }, user: { available: bound, verified: bound, userName: '验收用户', scope } } });

test('PRD1907 绑定只认服务端验证的用户授权和所需scope，缺CLI失败关闭且不泄露凭据', async () => {
  for (const raw of [status(false), status(true, ''), { verified: true, identities: { bot: { available: true, verified: true } } }]) {
    const binding = new FeishuBinding({ run: async () => raw }); assert.equal((await binding.status()).bound, false); await assert.rejects(binding.requireBound(), e => e.status === 428);
  }
  const binding = new FeishuBinding({ run: async () => { throw new Error('device-secret token-secret'); } });
  const state = await binding.status(); assert.equal(state.bound, false); assert.ok(!JSON.stringify(state).includes('secret')); await assert.rejects(binding.start(), e => !e.message.includes('secret'));
});
const selected = { mode: 'custom', appId: 'cli_fixture', profile: 'fixture-profile', ownerOpenId: 'ou_fixture' };
const localStatus = {
  appId: selected.appId,
  identities: { user: { openId: selected.ownerOpenId, status: 'ready', available: true, tokenStatus: 'valid', scope: requiredScopes.join(' ') } },
};
const timeout = () => Object.assign(new Error('CLI killed during verification'), { killed: true, signal: 'SIGTERM' });

test('慢于旧上限的联网核验成功时不检查本机凭据；手动连接检测也使用新上限', async () => {
  const calls = [];
  const binding = new FeishuBinding({ run: async (args, options) => {
    calls.push([args, options?.timeout]);
    if ((options?.timeout ?? 15_000) < 22_000) throw timeout();
    return { ...status(true), appId: selected.appId };
  } });
  const state = await binding.status();
  assert.equal(state.bound, true);
  assert.equal(state.verifyDeferred, undefined);
  assert.equal((await binding.connectionMonitor.check()).status, 'ok');
  assert.deepEqual(calls, Array.from({ length: 2 }, () => [['auth', 'status', '--json', '--verify'], 30_000]));
});

test('联网超时或网络中断时使用同一 profile 的有效本机凭据，记录延后而非联网成功', async () => {
  for (const onlineFailure of [timeout(), Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }), 'context deadline exceeded']) {
    const calls = [], logs = [];
    const binding = new FeishuBinding({ store: { setting: () => selected, runtimeLog: (...args) => logs.push(args) }, run: async (args, options) => {
      calls.push([args, options?.timeout]);
      if (!args.includes('--verify')) return localStatus;
      if (onlineFailure instanceof Error) throw onlineFailure;
      return { ...localStatus, identities: { user: { ...localStatus.identities.user, status: 'verify_failed', available: false, verified: false, message: onlineFailure } } };
    } });
    const state = await binding.requireBound();
    assert.equal(state.verifyDeferred, true);
    assert.equal(state.openId, selected.ownerOpenId);
    assert.match(state.notice, /本机有效凭据/);
    assert.deepEqual(calls, [
      [['--profile', selected.profile, 'auth', 'status', '--json', '--verify'], 30_000],
      [['--profile', selected.profile, 'auth', 'status', '--json'], 5_000],
    ]);
    assert.ok(logs.some(([event, details, level]) => event === 'feishu.verify.deferred' && details.code === 'FEISHU_VERIFY_DEFERRED' && level === 'warn'));
    assert.ok(!logs.some(([, details]) => ['OK', 'USER_AUTH_REQUIRED'].includes(details.code)));
    const diagnostic = await binding.connectionMonitor.check();
    assert.equal(diagnostic.status, 'error');
    assert.ok(diagnostic.checks.some(check => ['TIMEOUT', 'NETWORK_ERROR'].includes(check.code)));
    assert.equal(calls.length, 3, 'diagnostics do not substitute local readiness for remote checks');
  }
});

test('本机凭据不完整、无效或不匹配时继续报告核验超时，不开启扫码', async () => {
  const user = localStatus.identities.user;
  const asLocal = fields => ({ ...localStatus, identities: { user: { ...user, ...fields } } });
  for (const local of [null, { ...localStatus, appId: 'cli_different' }, { ...localStatus, dpopKeyStatus: 'missing' },
    asLocal({ openId: 'ou_different' }), asLocal({ tokenStatus: 'expired' }), asLocal({ tokenStatus: 'needs_refresh' }),
    asLocal({ tokenStatus: undefined }), asLocal({ scope: '' }), asLocal({ scope: requiredScopes }), asLocal({ message: 'DPoP key unavailable' }), new Error('local store failed SECRET')]) {
    const calls = [];
    const binding = new FeishuBinding({ store: { setting: () => selected }, run: async args => {
      calls.push(args);
      if (args.includes('--verify')) throw timeout();
      if (local instanceof Error) throw local;
      return local;
    } });
    const state = await binding.status();
    assert.equal(state.bound, false);
    assert.equal(state.available, false);
    assert.equal(state.code, 'FEISHU_CHECK_TIMEOUT');
    assert.match(state.error, /联网核验超时/);
    assert.ok(!JSON.stringify(state).includes('SECRET'));
    await assert.rejects(binding.start(), e => e.status === 503 && e.code === 'FEISHU_CHECK_TIMEOUT');
    assert.ok(calls.every(args => args.includes('status')));
  }
});

test('飞书明确拒绝、密钥故障或无效输出不回退到本机凭据', async () => {
  for (const user of [
    { status: 'verify_failed', message: 'HTTP 401: token revoked' },
    { status: 'verify_failed', message: 'HTTP 403: timeout' },
    { status: 'verify_failed', message: 'x509: certificate expired; timeout' },
    { status: 'error', message: 'Local keychain timeout' },
    { status: 'missing', available: false },
  ]) {
    const calls = [];
    const binding = new FeishuBinding({ run: async args => {
      calls.push(args);
      return args.includes('--verify') ? { appId: selected.appId, identities: { user } } : localStatus;
    } });
    assert.equal((await binding.status()).bound, false);
    assert.equal(calls.length, 1);
  }
  let calls = 0;
  const binding = new FeishuBinding({ run: async () => { calls++; return 'timeout: not JSON'; } });
  assert.equal((await binding.status()).bound, false);
  assert.equal(calls, 1);
});

test('确认扫码不以本机凭据代替对新身份的联网核验', async () => {
  let online = true;
  const binding = new FeishuBinding({ run: async (args, options) => {
    if (args.includes('status')) {
      if (!online) { assert.ok(args.includes('--verify')); throw timeout(); }
      return { ...status(false), appId: selected.appId };
    }
    if (args.includes('qrcode')) { writeFileSync(resolve(options.cwd, args.at(-1)), png); return ''; }
    if (args.includes('--device-code')) { online = false; return { ok: true }; }
    return { device_code: 'fixture-device-code', verification_url: 'https://accounts.feishu.cn/device?code=fixture' };
  } });
  try {
    const flow = await binding.start();
    await assert.rejects(binding.complete(flow.flowId), /联网核验超时/);
    assert.equal(binding.flow.id, flow.flowId);
  } finally { binding.close(); }
});

test('PRD1907 二维码split flow、并发幂等、服务端完成与敏感字段隔离', async () => {
  let bound = false, logins = 0; const calls = [];
  const binding = new FeishuBinding({ run: async (args, options = {}) => {
    calls.push(args);
    if (args[1] === 'status') return status(bound);
    if (args[1] === 'qrcode') { writeFileSync(resolve(options.cwd ?? '.',args.at(-1)), png); return ''; }
    if (args.includes('--no-wait')) { logins++; return { device_code: 'private-device-code', verification_url: 'https://accounts.feishu.cn/device?code=fixture', expires_in: 600 }; }
    if (args.includes('--device-code')) { bound = true; return { success: true }; }
  } });
  try {
    const [a,b] = await Promise.all([binding.start(), binding.start()]); assert.deepEqual(a,b); assert.equal(logins,1); assert.ok(!JSON.stringify(a).includes('private-device-code')); assert.equal(binding.qr(a.flowId).length,png.length);
    assert.equal((await binding.start()).flowId,a.flowId); assert.equal(calls.filter(a=>a.includes('--device-code')).length,0);
    await assert.rejects(binding.complete('wrong-flow'), /过期/); assert.equal((await binding.complete(a.flowId)).bound,true); assert.throws(()=>binding.qr(a.flowId),/失效/);
    assert.equal((await binding.start()).bound,true); assert.equal(logins,1);
  } finally { binding.close(); }
});
test('PRD1907 过期授权需重新发起，不接受非官方URL与假二维码', async () => {
  let serial=0;
  const binding = new FeishuBinding({ run: async (args, options = {}) => {
    if(args[1]==='status') return status(false);
    if(args[1]==='qrcode') { writeFileSync(resolve(options.cwd ?? '.',args.at(-1)),'not png'); return ''; }
    return { device_code: 'secret-'+serial++, verification_url: 'https://accounts.feishu.cn/device?code='+serial, expires_in:600 };
  }});
  try { const first=await binding.start(); assert.throws(()=>binding.qr(first.flowId),/格式/); binding.flow.expires=Date.now()-1; await assert.rejects(binding.complete(first.flowId),/过期/); const second=await binding.start(); assert.notEqual(first.flowId,second.flowId); }
  finally { binding.close(); }
  const bad=new FeishuBinding({run:async (args, options = {})=>args[1]==='status'?status(false):{device_code:'secret',verification_url:'https://evil.example/authorize'}}); await assert.rejects(bad.start(),/无法发起/);
});

test('绑定权限：目录读取按可选能力申请，缺失时仍允许调研，不申请搜索权限', async () => {
  const writeScopes = 'auth:user.id:read contact:user.basic_profile:readonly docx:document:create docx:document:write_only docx:document:readonly docs:document:import docs:document.media:upload docs:document.media:download drive:drive.metadata:readonly drive:file:upload drive:file:download space:folder:create offline_access';
  assert.ok(optionalScopes.includes('space:document:retrieve')); assert.ok(!requiredScopes.includes('search:docs:read'));
  for (const scope of ['docs:document.media:upload','docs:document.media:download','drive:file:upload','drive:file:download']) assert.ok(requiredScopes.includes(scope));
  const loggedIn = new FeishuBinding({ run: async () => status(true, writeScopes) });
  assert.equal((await loggedIn.requireBound()).bound, true); assert.equal((await loggedIn.start()).bound, true);
  let grant;
  const binding = new FeishuBinding({ run: async (args, options = {}) => {
    if (args[1] === 'status') return status(false);
    if (args[1] === 'qrcode') { writeFileSync(resolve(options.cwd ?? '.',args.at(-1)), png); return ''; }
    grant = args[args.indexOf('--scope') + 1]; return { device_code: 'private', verification_url: 'https://accounts.feishu.cn/device?code=write-only', expires_in: 600 };
  } });
  try { await binding.start(); assert.ok(grant.includes('space:document:retrieve')); assert.ok(!grant.includes('search:docs:read')); }
  finally { binding.close(); }
});

test('FR02 机器人身份不可用时保留文档绑定但明确标记通知未就绪', async () => {
  const binding = new FeishuBinding({ run: async () => ({
    appId: 'cli_fixture',
    identities: {
      bot: { status: 'missing', available: false, verified: false },
      user: { available: true, verified: true, openId: 'ou_fixture', scope: requiredScopes.join(' ') },
    },
  }) });
  try {
    const state = await binding.status();
    assert.equal(state.bound, true);
    const monitor = await binding.connectionMonitor.check();
    assert.ok(monitor.checks.some(check => check.phase === 'bot_identity' && check.code === 'BOT_NOT_READY'));
    assert.equal(monitor.status, 'error');
  } finally { binding.close(); }
});

test('回归：macOS临时二维码路径通过指定CLI工作目录落在允许根内', async () => {
  let qrOptions, qrPath;
  const binding = new FeishuBinding({ run: async (args, options) => {
    if (args[1] === 'status') return status(false);
    if (args[1] === 'qrcode') { qrOptions = options; qrPath = args.at(-1); assert.equal(isAbsolute(qrPath), false); assert.equal(dirname(resolve(options.cwd,qrPath)), options.cwd); writeFileSync(resolve(options.cwd,qrPath), png); return ''; }
    return { device_code: 'private', verification_url: 'https://accounts.feishu.cn/device?code=path-test', expires_in: 600 };
  } });
  try { const flow = await binding.start(); assert.ok(qrOptions.cwd); assert.equal(binding.qr(flow.flowId).length, png.length); }
  finally { binding.close(); }
});

test('PRD1951 已绑定也可并发幂等重新绑定，新二维码替换旧流程，确认后切换账号', async () => {
  let userName='原账号', issued=0;const calls=[];
  const binding=new FeishuBinding({run:async (args, options = {})=>{
    calls.push(args);
    if(args[1]==='status')return {identities:{user:{...status(true).identities.user,userName}}};
    if(args[1]==='qrcode'){writeFileSync(resolve(options.cwd ?? '.',args.at(-1)),png);return '';}
    if(args.includes('--device-code')){assert.equal(args[args.indexOf('--device-code')+1],'private-2');userName='新账号';return {success:true};}
    issued++;return {device_code:'private-'+issued,verification_url:'https://accounts.feishu.cn/device?code=rebind-'+issued,expires_in:600};
  }});
  try{
    assert.equal((await binding.start()).bound,true);assert.equal(issued,0);
    const [first,duplicate]=await Promise.all([binding.start({rebind:true}),binding.start({rebind:true})]);assert.deepEqual(first,duplicate);assert.equal(issued,1);assert.equal(first.rebind,true);assert.equal((await binding.status()).userName,'原账号');
    const fresh=await binding.start({rebind:true});assert.notEqual(first.flowId,fresh.flowId);assert.notEqual(first.authorizationUrl,fresh.authorizationUrl);assert.throws(()=>binding.qr(first.flowId),/失效/);await assert.rejects(binding.complete(first.flowId),/过期/);
    assert.ok(!JSON.stringify(fresh).includes('private-'));assert.equal((await binding.complete(fresh.flowId)).userName,'新账号');assert.equal((await binding.status()).userName,'新账号');assert.ok(!calls.some(a=>a.includes('logout')));
  }finally{binding.close();}
});
test('PRD1951 重新绑定生成失败不会注销原账号，确认中重复请求返回409并保留当前流程',async()=>{
 let fail=true,finish;const binding=new FeishuBinding({run:async (args, options = {})=>{
  if(args[1]==='status')return status(true);
  if(args[1]==='qrcode'){if(fail)throw new Error('private-error');writeFileSync(resolve(options.cwd ?? '.',args.at(-1)),png);return '';}
  if(args.includes('--device-code')){await new Promise(resolve=>{finish=resolve;});return {success:true};}
  return {device_code:'private-code',verification_url:'https://accounts.feishu.cn/device?code=locking',expires_in:600};
 }});
 try{
  await assert.rejects(binding.start({rebind:true}),e=>e.status===503&&!e.message.includes('private'));assert.equal((await binding.status()).bound,true);
  fail=false;const flow=await binding.start({rebind:true});const completed=binding.complete(flow.flowId);await assert.rejects(binding.start({rebind:true}),e=>e.status===409);assert.equal(binding.flow.id,flow.flowId);finish();assert.equal((await completed).bound,true);
 }finally{binding.close();}
});

test('PRD1990 二维码显示授权应用，确认固定使用发起时的profile且不创建应用', async () => {
 let selected={mode:'custom',appId:'cli_personal123',profile:'research-fixture'},bound=false;const calls=[];
 const binding=new FeishuBinding({store:{setting:key=>key==='feishu-application'?selected:null},run:async (args, options = {})=>{
  calls.push(args);assert.deepEqual(args.slice(0,2),['--profile','research-fixture']);const cmd=args.slice(2);
  if(cmd[1]==='status')return {...status(bound),appId:'cli_personal123',identities:{...status(bound).identities,bot:{appName:'个人授权应用'}}};
  if(cmd[0]==='contact')return {ok:true,data:{user:{union_id:'on_fixture'}}};
  if(cmd[1]==='qrcode'){writeFileSync(resolve(options.cwd ?? '.',cmd.at(-1)),png);return '';}
  if(cmd.includes('--device-code')){bound=true;return {success:true};}
  return {device_code:'private-code',verification_url:'https://accounts.feishu.cn/device?code=personal',expires_in:600};
 }});
 try{const flow=await binding.start();assert.equal(flow.appId,'cli_personal123');assert.equal(flow.appName,'个人授权应用');selected={mode:'default'};assert.equal((await binding.complete(flow.flowId)).bound,true);assert.ok(calls.every(args=>!args.includes('config')&&!args.includes('init')));}
 finally{binding.close();}
});

test('PRD1990 默认应用在授权途中变更时不误报绑定成功',async()=>{
 let changed=false;const binding=new FeishuBinding({run:async (args, options = {})=>{
  if(args[1]==='status')return {...status(changed),appId:changed?'cli_changed123':'cli_original123'};
  if(args[1]==='qrcode'){writeFileSync(resolve(options.cwd ?? '.',args.at(-1)),png);return '';}
  if(args.includes('--device-code')){changed=true;return {success:true};}
  return {device_code:'private-code',verification_url:'https://accounts.feishu.cn/device?code=changed',expires_in:600};
 }});
 try{const flow=await binding.start();await assert.rejects(binding.complete(flow.flowId),e=>e.status===409&&/应用已发生变化/.test(e.message));}finally{binding.close();}
});

test('授权失效时报告未绑定，由用户手动发起扫码，状态检查不修改凭据',async()=>{
  const calls=[];let valid=false;const binding=new FeishuBinding({run:async args=>{calls.push(args);return {appId:'cli_default123',dpopKeyStatus:valid?'available':'missing',identities:{user:{available:valid,verified:valid,scope:requiredScopes.join(' ')}}};}});
  try{assert.equal((await binding.status()).bound,false);await assert.rejects(binding.requireBound(),e=>e.status===428);assert.ok(calls.every(a=>a[1]==='status'));valid=true;assert.equal((await binding.status()).bound,true);}finally{binding.close();}
});

test('手动重新授权固定使用所选profile，不注销账号或修改DPoP设置',async()=>{
 const calls=[],selected={mode:'custom',appId:'cli_manual123',profile:'research-manual'};
 const binding=new FeishuBinding({store:{setting:()=>selected},run:async(args,options={})=>{calls.push(args);const cmd=args.slice(2);if(cmd[1]==='status')return {appId:selected.appId,identities:{user:{available:false}}};if(cmd[1]==='qrcode'){writeFileSync(resolve(options.cwd,cmd.at(-1)),png);return '';}return {device_code:'private-manual',verification_url:'https://accounts.feishu.cn/device?code=manual',expires_in:600};}});
 try{const flow=await binding.start({rebind:true});assert.ok(flow.flowId);assert.ok(calls.every(a=>a[0]==='--profile'&&a[1]===selected.profile));assert.ok(calls.every(a=>!a.includes('logout')&&!a.includes('config')));}finally{binding.close();}
});

test('手动授权在用户确认前不交换device code，确认完成后返回绑定状态',async()=>{
 let bound=false,exchanges=0;const binding=new FeishuBinding({run:async(args,options={})=>{if(args[1]==='status')return {appId:'cli_default123',...status(bound)};if(args[1]==='qrcode'){writeFileSync(resolve(options.cwd,args.at(-1)),png);return '';}if(args.includes('--device-code')){exchanges++;bound=true;return {ok:true};}return {device_code:'private-manual',verification_url:'https://accounts.feishu.cn/device?code=manual',expires_in:600};}});
 try{const flow=await binding.start();assert.equal(exchanges,0);assert.equal((await binding.status()).bound,false);assert.equal((await binding.start()).flowId,flow.flowId);assert.equal((await binding.complete(flow.flowId)).bound,true);assert.equal(exchanges,1);}finally{binding.close();}
});

test('已绑定用户不会被遗留的应用扫码窗口阻断启动', async () => {
  const binding = new FeishuBinding({ run: async () => status(true) });
  Object.defineProperty(binding.registration, 'busy', { value: true });
  try { assert.equal((await binding.requireBound()).bound, true); }
  finally { binding.close(); }
});

test('未绑定时遗留扫码窗口给出明确的取消提示', async () => {
  const binding = new FeishuBinding({ run: async () => status(false) });
  Object.defineProperty(binding.registration, 'busy', { value: true });
  try { await assert.rejects(binding.requireBound(), e => e.status === 428 && /二维码仍在等待扫码/.test(e.message)); }
  finally { binding.close(); }
});

test('PRD519 删除权限为可选能力，旧绑定仍可调研，已有授权时标记可删除',async()=>{
 assert.ok(requiredScopes.includes('space:document:delete'));assert.ok(optionalScopes.includes('space:document:delete'));
 const without=requiredScopes.filter(s=>s!=='space:document:delete').join(' ');
 for(const [scope,expected] of [[without,false],[requiredScopes.join(' '),true]]){
  const binding=new FeishuBinding({run:async()=>status(true,scope)});
  try{const state=await binding.requireBound();assert.equal(state.bound,true);assert.equal(state.deletionReady,expected);}finally{binding.close();}
 }
});

test('后台共享核验，失效暂停只针对原账号，手动核验成功立即继续', async () => {
  let valid=false, calls=0;
  const binding=new FeishuBinding({run:async()=>{
    calls++;
    const state=status(valid);
    state.appId=selected.appId;
    state.identities.user.openId=selected.ownerOpenId;
    return state;
  }});
  try {
    const probe=()=>binding.requireBound(selected,{background:true});
    const results=await Promise.allSettled([probe(),probe()]);
    assert.ok(results.every(r=>r.reason?.status===428));
    assert.equal(calls,1);
    assert.ok(binding.backgroundPaused(selected));
    assert.equal(binding.backgroundPaused({...selected,ownerOpenId:'ou_other'}),false);
    await assert.rejects(probe(),{status:428});
    assert.equal(calls,1);
    valid=true;
    assert.equal((await binding.status(selected)).bound,true);
    assert.equal(binding.backgroundPaused(selected),false);
    assert.equal((await probe()).openId,selected.ownerOpenId);
    assert.equal(calls,3);
  } finally {binding.close();}
});

test('联网核验超时不会被当作飞书账号失效',async()=>{
  const binding=new FeishuBinding({run:async()=>{throw Object.assign(new Error('timeout'),{code:'ETIMEDOUT'});}});
  try {
    await assert.rejects(binding.requireBound(selected,{background:true}),{status:428});
    assert.equal(binding.backgroundPaused(selected),false);
  } finally {binding.close();}
});

test('飞书绑定仅重查短暂网络故障，本机生成官方二维码，换码成功后仅重试联网核验',async()=>{
  let probes=0,exchanges=0,starts=0;
  const records=[];
  const store={setting(){},telemetry:{binding:()=> (...args)=>records.push(args)}};
  const binding=new FeishuBinding({store,run:async args=>{
    if(args[1]==='status'){
      if(!args.includes('--verify'))throw Error('local unavailable');
      if(++probes===1 || probes===3)throw Object.assign(Error('private-network'),{code:'ECONNRESET'});
      return status(probes===4);
    }
    if(args[1]==='qrcode')throw Object.assign(Error('private-path'),{code:'ENOENT'});
    if(args.includes('--device-code')){exchanges++;return {success:true};}
    starts++;
    return {device_code:'secret',verification_url:'https://accounts.feishu.cn/device?code=private'};
  }});
  try {
    const flow=await binding.start();
    const qr=binding.qr(flow.flowId);
    assert.deepEqual(qr.subarray(0,8),png.subarray(0,8));
    await assert.rejects(binding.complete(flow.flowId),e=>e.status===428);
    assert.equal((await binding.complete(flow.flowId)).bound,true);
    assert.deepEqual([probes,starts,exchanges],[4,1,1]);
    assert.equal(records.length,1);
    assert.equal(records[0][0],'success');
    assert.equal(records[0][2].renderer,'local');
    assert.equal(records[0][2].retried,true);
    assert.doesNotMatch(JSON.stringify(records),/private|secret/);
  }finally{binding.close();}
});

test('策略限制不发起授权、不重复尝试、不降级',async()=>{
  let calls=0;
  const binding=new FeishuBinding({run:async()=>{calls++;return {code:21001};}});
  try {
    await assert.rejects(binding.start(),e=>e.code==='FEISHU_POLICY_RESTRICTED');
    await assert.rejects(binding.start(),{code:'FEISHU_POLICY_RESTRICTED'});
    assert.equal(calls,1);
  }finally{binding.close();}
});

function confirmationFixture(t,{initial=false,exchange=()=>{throw timeout();},verify=()=>({...localStatus,identities:{user:{...localStatus.identities.user,verified:true}}})}={}) {
  const exchanges=[],results=[],probes=[];
  let application=selected;
  const store={setting:()=>application,telemetry:{binding:()=> (...args)=>results.push(args)}};
  const binding=new FeishuBinding({store,run:async(args,options)=>{
    assert.deepEqual(args.slice(0,2),['--profile',selected.profile]);
    if (args.includes('status')) {
      probes.push(args);
      if (!exchanges.length) return {appId:selected.appId,identities:{user:{...localStatus.identities.user,verified:initial,available:initial}}};
      return verify(probes.length-1);
    }
    if (args.includes('qrcode')) {writeFileSync(resolve(options.cwd,args.at(-1)),png);return '';}
    if (args.includes('--device-code')) {exchanges.push(options.timeout);return exchange(exchanges.length);}
    return {device_code:'SECRET_DEVICE',verification_url:'https://accounts.feishu.cn/device?code=SECRET_QR',expires_in:600};
  }});
  t.after(()=>binding.close());
  return {binding,exchanges,results,probes,change:app=>{application=app;}};
}

test('确认允许慢响应；CLI 超时立即核实原应用和个人身份，多个确认只换码一次',async t=>{
  for (const slow of [true,false]) {
    const {binding,exchanges,results,probes}=confirmationFixture(t,slow?{exchange:()=>({ok:true})}:{});
    const {flowId}=await binding.start();
    const [a,b]=await Promise.all([binding.complete(flowId),binding.complete(flowId)]);
    assert.equal(a.bound,true);
    assert.deepEqual(a,b);
    assert.deepEqual(exchanges,[45_000]);
    assert.equal(probes.length,2);
    assert.ok(probes.every(args=>args.includes('--verify')));
    assert.equal(results.length,1);
    assert.equal(results[0][0],'success');
    assert.equal(Boolean(results[0][2].timeoutRecovered),!slow);
    assert.equal(binding.flow,null);
    assert.doesNotMatch(JSON.stringify([results,binding.recentChecks()]),/SECRET|fixture|ou_|cli_/);
  }
});

test('超时后保留原二维码，手动再确认先读迟到结果，有效期限制等待时间',async t=>{
  const {binding,exchanges,results}=confirmationFixture(t,{verify:n=>({
    appId:selected.appId,identities:{user:{...localStatus.identities.user,verified:n>1}}})});
  const {flowId}=await binding.start();
  binding.flow.expires=Date.now()+7000;
  await assert.rejects(binding.complete(flowId),{status:409,code:'FEISHU_CONFIRM_TIMEOUT',conflictReason:'exchange_timeout'});
  assert.equal(binding.flow.id,flowId);
  assert.equal(results.length,0);
  assert.equal((await binding.complete(flowId)).bound,true);
  assert.equal(exchanges.length,1);
  assert.ok(exchanges[0]>0 && exchanges[0]<=7000);
  assert.equal(results[0][2].timeoutRecovered,true);
});

test('超时二次核验不能用旧账号、其他应用、错误身份、缺权或本地凭据报成功',async t=>{
  const user={...localStatus.identities.user,verified:true};
  for (const item of [
    {initial:true},
    {verify:()=>({appId:'cli_other',identities:{user}})},
    {verify:()=>({appId:selected.appId,identities:{user:{...user,openId:'ou_other'}}})},
    {verify:()=>({appId:selected.appId,identities:{user:{...user,scope:''}}})},
    {verify:()=>{throw timeout();}},
    {verify:()=>({code:21001})},
    {changed:true}
  ]) {
    const {binding,exchanges,probes,results,change}=confirmationFixture(t,item);
    const {flowId}=await binding.start({rebind:true});
    if (item.changed) change({...selected,profile:'other'});
    await assert.rejects(binding.complete(flowId),e=>[409,428].includes(e.status));
    assert.equal(exchanges.length,1);
    assert.equal(probes.length,2);
    assert.ok(probes.every(args=>args.includes('--verify')));
    assert.equal(results.length,0);
    assert.equal(binding.flow.id,flowId);
  }
});

test('等待手机确认仅按用户操作重试，明确拒绝不启动超时补查',async t=>{
  for (const reason of ['authorization_pending','permission denied','code: 21001']) {
    const {binding,exchanges,probes}=confirmationFixture(t,{exchange:n=>{
      if (n===1) throw new Error(reason);
      return {ok:true};
    }});
    const {flowId}=await binding.start();
    await assert.rejects(binding.complete(flowId),e=>e.status===409 && e.conflictReason===({
      authorization_pending:'exchange_pending','permission denied':'exchange_denied','code: 21001':'policy_restricted'
    })[reason]);
    assert.equal(exchanges.length,1);
    assert.equal(probes.length,1);
    if (reason==='code: 21001') {
      await assert.rejects(binding.complete(flowId),{code:'FEISHU_POLICY_RESTRICTED'});
      await assert.rejects(binding.start(),{code:'FEISHU_POLICY_RESTRICTED'});
      assert.equal(exchanges.length,1);
      assert.equal(probes.length,1);
      assert.equal((await binding.status()).bound,true);
      assert.equal((await binding.start()).bound,true);
    }
    if (reason==='authorization_pending') {
      assert.equal((await binding.complete(flowId)).bound,true);
      assert.equal(exchanges.length,2);
    }
  }
});

test('监听检查复用后台策略冷却，交互确认恢复后重新核对同一账号',async ()=>{
  let calls=0, response={code:21001};
  const binding=new FeishuBinding({run:async ()=>{calls++; return response;}});
  assert.equal(await binding.listenerAuthorization(selected),'policy');
  assert.equal(await binding.listenerAuthorization(selected),'policy');
  assert.equal(calls,1);
  response={...status(true),appId:selected.appId};
  response.identities.user.openId=selected.ownerOpenId;
  assert.equal((await binding.status(selected)).bound,true);
  assert.equal(await binding.listenerAuthorization(selected),'verified');
  response.identities.user.openId='ou_other';
  assert.equal(await binding.listenerAuthorization(selected),'mismatch');
});

test('飞书交互检查拒绝后，迟到的后台成功不得放行监听',async ()=>{
  let finish;
  const first=new Promise(resolve=>{finish=resolve;});
  let calls=0;
  const binding=new FeishuBinding({run:async()=>++calls===1 ? first : {code:21001}});
  const pending=binding.listenerAuthorization(selected);
  assert.equal((await binding.status(selected)).code,'FEISHU_POLICY_RESTRICTED');
  const valid=status(true);
  valid.identities.user.openId=selected.ownerOpenId;
  finish({...valid,appId:selected.appId});
  assert.equal(await pending,'policy');
});

test('并发打开原绑定共享正在核验的结果，换绑不能复用原身份',async t=>{
  let resolve;
  const waiting=new Promise(done=>{resolve=done;});
  const {binding,exchanges}=confirmationFixture(t,{exchange:()=>waiting});
  const {flowId}=await binding.start();
  const confirming=binding.complete(flowId);
  const duplicate=binding.start();
  await assert.rejects(binding.start({rebind:true}),e=>e.conflictReason==='confirmation_busy');
  resolve({ok:true});
  const [first,second]=await Promise.all([confirming,duplicate]);
  assert.equal(first.bound,true);
  assert.deepEqual(first,second);
  assert.equal(exchanges.length,1);
});

test('应用权限拒绝有独立分类和入口，原二维码可在权限补齐后继续',async t=>{
  const {binding,exchanges}=confirmationFixture(t,{exchange:n=>{
    if(n===1)throw new Error('permission denied');
    return {ok:true};
  }});
  const {flowId}=await binding.start();
  await assert.rejects(binding.complete(flowId),{code:'FEISHU_APP_ACCESS_DENIED',conflictReason:'exchange_denied'});
  assert.equal(binding.flow.id,flowId);
  assert.equal((await binding.complete(flowId)).bound,true);
  assert.equal(exchanges.length,2);
});

test('首次确认超时后可读到迟到的在线凭证，不重复换码',async t=>{
  const {binding,exchanges,results,probes}=confirmationFixture(t,{verify:n=>({
    appId:selected.appId,identities:{user:{...localStatus.identities.user,verified:n>1}}})});
  const {flowId}=await binding.start();
  assert.equal((await binding.complete(flowId)).bound,true);
  assert.equal(exchanges.length,1);
  assert.equal(probes.length,3);
  const details=results[0][2];
  assert.deepEqual([details.timeoutRecovered,details.rechecks,details.timeoutProof],[true,2,'delayed']);
  assert.ok(details.exchangeMs>=0 && details.recheckMs>=0);
});

test('飞书迟到授权在第三次短核验恢复，保留耗时且不重放设备码',async t=>{
  const {binding,exchanges,results,probes}=confirmationFixture(t,{verify:n=>({
    appId:selected.appId,identities:{user:{...localStatus.identities.user,verified:n===3}}})});
  const {flowId}=await binding.start();
  assert.equal((await binding.complete(flowId)).bound,true);
  assert.equal(exchanges.length,1);
  assert.equal(probes.length,4);
  const details=results[0][2];
  assert.deepEqual([details.recoveryMethod,details.rechecks,details.timeoutProof],['late',3,'late']);
  assert.ok(details.recoveryMs>=3900);
});
