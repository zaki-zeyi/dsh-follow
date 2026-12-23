import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createBindingCliPreflight, inspectLarkCli } from '../server/lark-setup.mjs';
import { defaultLarkAbsent, managedLarkPath, managedLarkDirectory } from '../server/lark-launch.mjs';
import { installLarkCli, larkRelease, LARK_VERSION, publishVerifiedLarkArchive } from '../server/lark-install.mjs';
import { FeishuBinding, requiredScopes } from '../server/feishu-binding.mjs';
import { createApp } from '../server/app.mjs';
import { fixture } from './helpers.mjs';

const ready = { status: 'ready', version: LARK_VERSION, code: 'OK', autoInstallEligible: false };
const missing = { status: 'missing', code: 'LARK_CLI_NOT_FOUND', message: '找不到 CLI', autoInstallEligible: true };
const enoent = () => Object.assign(Error('missing'), { code: 'ENOENT' });
const jsonPost = body => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
async function temp(t) {
  const home = await mkdtemp(join(tmpdir(), 'lark 安装 & ')); t.after(() => rm(home, { recursive: true, force: true })); return home;
}

test('自动安装只信任固定版本与官方平台 SHA256 资产', () => {
  const digests = new Set();
  for (const platform of ['win32','darwin','linux']) for (const arch of ['x64','arm64',...(platform === 'linux' ? ['riscv64'] : [])]) {
    const a = larkRelease(platform, arch);
    const name = `lark-cli-1.0.100-${platform === 'win32' ? 'windows' : platform}-${arch === 'x64' ? 'amd64' : arch}.${platform === 'win32' ? 'zip' : 'tar.gz'}`;
    assert.equal(a.url, `https://registry.npmmirror.com/-/binary/lark-cli/v1.0.100/${name}`);
    assert.equal(a.binary, platform === 'win32' ? 'lark-cli.exe' : 'lark-cli');
    assert.match(a.sha256,/^[0-9a-f]{64}$/); digests.add(a.sha256);
  }
  assert.equal(digests.size,7); assert.equal(larkRelease('freebsd','x64'),null); assert.equal(larkRelease('win32','ia32'),null);
});

test('真正的默认命令 ENOENT 才可安装；错误字符串、超时、权限、显式命令、未知平台不可安装', async () => {
  for (const [command, error, arch, absent, eligible] of [
    ['lark-cli',enoent(),'x64',true,true], ['custom-cli',enoent(),'x64',true,false], ['/bad/lark-cli',enoent(),'x64',true,false],
    ['lark-cli',enoent(),'x64',false,false], ['lark-cli',enoent(),'ia32',true,false],
    ...['EACCES','ETIMEDOUT','ENOTFOUND',1,3].map(code=>['lark-cli',Object.assign(Error('token not found ENOENT SECRET'),{code}),'x64',true,false]),
  ]) {
    const inspect = () => inspectLarkCli(command, { platform:'linux', arch, absent:()=>absent, run:async (_cmd,args)=>{assert.deepEqual(args,['--version']);throw error;} });
    const state = await inspect(); assert.equal(state.autoInstallEligible, eligible); assert.ok(!JSON.stringify(state).includes('SECRET'));
    if (!eligible) {
      let installs = 0; await assert.rejects(createBindingCliPreflight(command, inspect, () => installs++)(), e => e.status === 503); assert.equal(installs,0);
      if (error.code !== 'ENOENT' || !absent) assert.equal(state.status,'unavailable');
    }
  }
});

test('系统 shim 和旧版软链不影响专用安装，专用路径的残留软链不能覆盖', async t => {
  const home = await temp(t), bin = join(home,'bin'); await mkdir(bin);
  const env = { PATH:bin };
  for (const platform of ['linux','darwin','win32']) assert.ok(defaultLarkAbsent({ home,env,platform }));
  await writeFile(join(bin,'lark-cli.cmd'),'fake shim'); assert.equal(defaultLarkAbsent({home,env,platform:'win32'}),true);
  if (process.platform !== 'win32') {
    await symlink(join(home,'absent'),join(bin,'lark-cli')); assert.equal(defaultLarkAbsent({home,env,platform:'linux'}),true);
    const options = { home, platform:'linux', arch:'x64' };
    await mkdir(join(home, ...managedLarkDirectory(options)), { recursive:true });
    await symlink(join(home,'absent'), managedLarkPath(options));
    assert.equal(defaultLarkAbsent(options),false);
    await assert.rejects(installLarkCli(options), /invalid managed CLI target/);
  }
});

test('平台系统 tar 仅发布指定程序，路径可含中文及空格，不会覆盖并发落盘的文件', async t => {
  const src = await temp(t), bin = await temp(t), stage = await temp(t);
  const windows = process.platform === 'win32', name = windows ? 'lark-cli.exe' : 'lark-cli';
  const tar = windows ? join(process.env.SystemRoot,'System32','tar.exe') : '/usr/bin/tar';
  const archive = windows ? 'fixture.zip' : 'fixture.tar.gz';
  await writeFile(join(src,name),'fixture binary'); await writeFile(join(src,'other.txt'),'not installed');
  await promisify(execFile)(tar,[windows ? '-acf' : '-czf',archive,name,'other.txt'],{cwd:src,windowsHide:true});
  const publish = async dir => {
    await copyFile(join(src,archive),join(dir,'release.archive'));
    await publishVerifiedLarkArchive(dir,bin,process.platform);
  };
  await publish(stage);
  assert.deepEqual((await readdir(stage)).sort(),[name,'release.archive'].sort()); assert.deepEqual(await readdir(bin),[name]); assert.equal(await readFile(join(bin,name),'utf8'),'fixture binary');
  if (!windows) assert.equal((await stat(join(bin,name))).mode & 0o777,0o700);
  const stage2=await temp(t); await writeFile(join(bin,name),'pre-existing file'); await publish(stage2);
  assert.equal(await readFile(join(bin,name),'utf8'),'pre-existing file');
});

test('并发安装共享镜像下载；CDN 内容仍须校验，失败清理且不覆盖现有程序', async t => {
  const home = await temp(t), requests = [];
  const registry = larkRelease('linux','x64').url;
  const cdn = 'https://cdn.npmmirror.com/binaries/lark-cli/v1.0.100/lark-cli-1.0.100-linux-amd64.tar.gz';
  const fetchImpl = async (url, options) => {
    requests.push(url.href);
    assert.equal(options.redirect, 'manual'); assert.equal(options.credentials, 'omit');
    return url.href === registry ? Response.redirect(cdn) : new Response('not a trusted archive');
  };
  const install = () => installLarkCli({ home, platform:'linux', arch:'x64', fetchImpl });
  const a = install(), b = install(); assert.equal(a,b); await assert.rejects(a,/integrity/);
  assert.deepEqual(requests, [registry, cdn]);
  const bin = join(home,...managedLarkDirectory({platform:'linux',arch:'x64'})); assert.deepEqual(await readdir(bin),[]);
  await writeFile(join(bin,'lark-cli'),'pre-existing user file'); await install();
  assert.deepEqual(requests, [registry, cdn]); assert.equal(await readFile(join(bin,'lark-cli'), 'utf8'), 'pre-existing user file');
});

test('拒绝未授权跳转且镜像不可用时不改用其他来源', async t => {
  const home = await temp(t), registry = larkRelease('linux','x64').url;
  for (const target of ['https://untrusted.example', 'https://github.com', 'https://release-assets.githubusercontent.com',
    'https://objects.githubusercontent.com', 'https://cdn.npmmirror.com.evil.example', 'https://cdn.npmmirror.com:8443',
    'https://user:secret@cdn.npmmirror.com', 'http://cdn.npmmirror.com', null]) {
    const requests = [];
    const fetchImpl = async url => { requests.push(url.href); return target ? Response.redirect(target) : new Response('SECRET', { status: 503 }); };
    await assert.rejects(installLarkCli({home, platform:'linux', arch:'x64', fetchImpl}),
      { message: target ? 'untrusted release redirect' : 'release unavailable' });
    assert.deepEqual(requests, target ? [registry] : [registry,registry,registry]); assert.deepEqual(await readdir(join(home,...managedLarkDirectory({platform:'linux',arch:'x64'}))), []);
  }
});

test('自动安装不能跟随用户 bin 软链在 HOME 外写入文件', { skip: process.platform === 'win32' }, async t => {
  const home = await temp(t), other = await temp(t); await symlink(other,join(home,'.local'));
  let downloads = 0; await assert.rejects(installLarkCli({ home, fetchImpl:()=>downloads++ }),/outside home/);
  assert.deepEqual(await readdir(other),[]); assert.equal(downloads,0);
});

test('失败可重试且不泄漏诊断；未通过安装后复检不放行绑定', async () => {
  let installs = 0, checks = 0;
  const ensure = createBindingCliPreflight('lark-cli', async () => ++checks > 4 ? ready : missing, async () => { if (++installs === 1) throw Error('secret-path?token=SECRET'); });
  await assert.rejects(ensure(),e=>e.status===503 && e.code==='LARK_CLI_INSTALL_FAILED' && !e.message.includes('SECRET'));
  await assert.rejects(ensure(),e=>e.status===503 && e.code==='LARK_CLI_INSTALL_CHECK_FAILED');
  assert.deepEqual(await ensure(),ready); assert.equal(installs,3); assert.equal(checks,5);
  assert.deepEqual(await ensure(),ready); assert.equal(installs,3);
});

test('首次未配置默认应用与认证/网络/已有 profile 故障严格区分', async () => {
  const payload = { ok:false, error:{type:'config',subtype:'not_configured',message:'not configured'} };
  let error; const binding = new FeishuBinding({ run:async()=>{throw error;} });
  try {
    for (const [app,code,stderr,expected] of [
      [{mode:'default'},3,JSON.stringify(payload),true],
      [{mode:'custom',appId:'cli_prior',profile:'research-prior'},3,JSON.stringify(payload),true],
      [{mode:'default'},3,'not configured',false], [{mode:'default'},1,JSON.stringify(payload),false],
      [{mode:'default'},3,JSON.stringify({ok:false,error:{type:'auth',subtype:'not_configured'}}),false],
      [{mode:'default'},'ENOTFOUND','dns failed',false],
    ]) {
      error = Object.assign(Error('SECRET'),{code,stderr}); const state = await binding.status(app);
      assert.equal(state.available,expected); assert.equal(state.bound,false); assert.ok(!JSON.stringify(state).includes('SECRET'));
      if (app.mode === 'custom') { assert.equal(state.appId,app.appId); assert.equal(state.code,'APP_MISMATCH_OR_MISSING'); }
    }
  } finally { binding.close(); }
});

test('CLI 成功退出但个人身份核验失败时不安装、不发二维码；过期或缺失仍可授权', async () => {
  let status, installs = 0; const calls=[];
  const binding = new FeishuBinding({ inspectCLI:async()=>ready, installCLI:async()=>installs++, run:async args=>{
    calls.push(args); assert.ok(args.includes('status')); return {appId:'cli_auth123', identities:{user:{status,verified:false,available:false,message:'https://host/path?secret=SECRET'}}};
  } });
  try {
    for (status of ['verify_failed','error']) {
      const state=await binding.status(); assert.equal(state.available,false); assert.equal(state.code,'FEISHU_USER_CHECK_FAILED'); assert.ok(!JSON.stringify(state).includes('SECRET'));
      await assert.rejects(binding.start(),e=>e.status===503 && e.code==='FEISHU_USER_CHECK_FAILED');
    }
    for (status of ['missing','expired']) { const state=await binding.status(); assert.equal(state.bound,false); assert.equal(state.available,true); }
    assert.ok(calls.every(args=>args.includes('status'))); assert.equal(installs,0);
  } finally { binding.close(); }
});

test('GET/诊断无安装；并发绑定 POST 共享一次安装和复检，保留原应用和用户', async t => {
  const f = fixture(); let installed = false, installs = 0, postChecks = 0, registrations = 0;
  const explicit = { mode:'custom', appId:'cli_fixture123', profile:'research-prior' }; f.store.saveSetting('feishu-application',explicit);
  let unblock, entered; const inside = new Promise(resolve=>entered=resolve);
  const binding = new FeishuBinding({ store:f.store, inspectCLI:async()=>{if (installed) postChecks++;return installed ? ready : missing;},
    installCLI:async()=>{installs++;entered();await new Promise(resolve=>unblock=resolve);installed=true;}, registerApp:async()=>{registrations++;throw Error('not requested');},
    run:async args=>{assert.ok(args.includes('status'));if (!installed) throw enoent();return {appId:explicit.appId,identities:{user:{verified:true,available:true,userName:'原用户',scope:requiredScopes.join(' ')}}};} });
  f.service.binding = binding; const server = createApp(f.service).listen(0,'127.0.0.1');
  await new Promise(done=>server.once('listening',done)); const base=`http://127.0.0.1:${server.address().port}`;
  t.after(async()=>{unblock?.();server.closeAllConnections();await new Promise(done=>server.close(done));await f.close();});
  for (const path of ['feishu-cli','feishu-binding','feishu-registration','feishu-application']) assert.equal((await fetch(`${base}/api/${path}`)).status,200);
  assert.equal((await fetch(`${base}/api/feishu-monitor/check`,jsonPost({}))).status,200);
  assert.equal((await fetch(`${base}/api/feishu-cli`,jsonPost({url:'https://evil.example'}))).status,400);
  assert.equal((await fetch(`${base}/api/feishu-cli`,{...jsonPost({}),headers:{'content-type':'application/json',origin:'https://evil.example'}})).status,403);
  assert.equal(installs,0);
  const personal = fetch(`${base}/api/feishu-binding`,jsonPost({})); await inside;
  const preparing = binding.ensureCLI(); const duplicate = binding.ensureCLI(); assert.equal(preparing,duplicate); unblock();
  assert.deepEqual(await preparing,ready); const state = await (await personal).json(); assert.equal(state.bound,true); assert.equal(state.userName,'原用户');
  assert.equal(postChecks,1); assert.equal(installs,1); assert.equal(registrations,0); assert.deepEqual(binding.applicationSnapshot(),explicit);
  assert.deepEqual(await (await fetch(`${base}/api/feishu-cli`,jsonPost({}))).json(),ready); assert.equal(installs,1);
});

test('自动准备和登记在安装前后均检查任务繁忙，复检未通过不登记', async t => {
  const f = fixture(); let checks = 0, installs = 0, registered = 0; let becomeBusy = true;
  f.service.binding = new FeishuBinding({store:f.store, run:async()=>({}), inspectCLI:async()=>++checks%2===1?missing:ready, installCLI:async()=>{installs++;if(becomeBusy)f.service.active.set('test',{});}});
  f.service.binding.registration.start=()=>{registered++;return {status:'initializing'};};
  const server=createApp(f.service).listen(0,'127.0.0.1'); await new Promise(done=>server.once('listening',done));
  t.after(async()=>{server.closeAllConnections();await new Promise(done=>server.close(done));f.service.active.clear();await f.close();});
  const post=path=>fetch(`http://127.0.0.1:${server.address().port}/api/${path}`,jsonPost({}));
  for (const path of ['feishu-cli','feishu-registration']) {
    f.service.active.set('test',{}); const before=installs; assert.equal((await post(path)).status,409);assert.equal(installs,before);
    f.service.active.clear(); assert.equal((await post(path)).status,409); assert.equal(installs,before+1); assert.equal(registered,0);
  }
  becomeBusy=false; f.service.active.clear();assert.equal((await post('feishu-registration')).status,200);assert.equal(registered,1);
});

test('恢复已保存应用时只准备一次专用 CLI，身份检查等待安装完成且沿用原 profile', async t => {
  const app = {mode:'custom',appId:'cli_test123',profile:'original',ownerOpenId:'ou_user'};
  const store = { setting: key => key === 'feishu-application' ? app : undefined };
  const gate = Promise.withResolvers();
  let installs = 0, checks = 0, readyNow = false;
  const binding = new FeishuBinding({ store, inspectCLI: async () => readyNow ? ready : missing,
    installCLI: async () => { installs++; await gate.promise; readyNow = true; },
    run: async args => {
      checks++;
      assert.ok(readyNow);
      assert.deepEqual(args.slice(0, 2), ['--profile', 'original']);
      return {appId:app.appId,identities:{user:{verified:true,available:true,openId:'ou_user',scope:requiredScopes.join(' ')}}};
    },
  });
  t.after(() => binding.close());
  assert.equal(binding.restoreCLI(() => false), undefined);
  const active = binding.restoreCLI(() => true);
  assert.equal(active, binding.restoreCLI(() => true));
  const status = binding.status(), setup = binding.ensureCLI();
  await Promise.resolve();
  assert.equal(checks,0); assert.equal(installs,1);
  gate.resolve();
  assert.equal((await setup).version,LARK_VERSION);
  assert.equal((await status).bound,true);
  assert.equal(checks,1);assert.equal(installs,1);
  assert.equal(binding.preparingCLI,undefined);
  assert.deepEqual(binding.applicationSnapshot(),app);
});

test('访客、手动指定程序不触发下载，升级下载失败保持绑定并可重试', async t => {
  let app = { mode: 'default' }, installs = 0, installed = false;
  const logs = [];
  const options = { store: { setting: () => app, runtimeLog: (...args) => logs.push(args) },
    inspectCLI: async () => installed ? ready : missing,
    installCLI: async () => { if (!installs++) throw Error('private path SECRET'); installed = true; } };
  const binding = new FeishuBinding(options), explicit = new FeishuBinding({...options,command:'/opt/cli'});
  t.after(() => {binding.close();explicit.close();});
  assert.equal(binding.restoreCLI(() => true),undefined);
  app = { mode: 'custom', appId: 'cli_bound12', profile: 'existing' };
  assert.equal(explicit.restoreCLI(() => true),undefined);
  assert.equal(installs,0);
  await binding.restoreCLI(() => true);
  assert.equal(logs.length,1);
  assert.equal(logs[0][1].code, 'LARK_CLI_INSTALL_FAILED');
  assert.doesNotMatch(JSON.stringify(logs), /SECRET/);
  assert.equal(binding.applicationSnapshot(),app);
  assert.equal((await binding.ensureCLI()).version,LARK_VERSION);
  assert.equal(installs,2);
});

test('专用版本目录异常时不改用其他版本，也不覆盖已有文件', async () => {
  const state = await inspectLarkCli('lark-cli', { platform:'linux', arch:'x64',
    run:async () => ({stdout:'lark-cli version 1.0.101'}) });
  assert.equal(state.managed,true);
  assert.equal(state.status,'unavailable');
  assert.equal(state.autoInstallEligible,false);
  assert.equal(state.expectedVersion,LARK_VERSION);
  assert.equal(state.code,'CLI_INVALID_RESPONSE');
});

test('下载截止信号被包装为普通错误时仍有限重试，校验失败立即停止',async t=>{
  const home=await temp(t);
  let calls=0;
  await assert.rejects(installLarkCli({home,platform:'linux',arch:'x64',downloadTimeoutMs:500,fetchImpl:async(_, {signal})=>{
    if(++calls===1) return new Promise((_,reject)=>{
      const timer=setTimeout(()=>reject(Error('test deadline')),2000);
      signal.addEventListener('abort',()=>{ clearTimeout(timer); reject(Error('wrapped')); },{once:true});
    });
    return new Response('corrupt');
  }}),error=>{
    assert.deepEqual(error.firstFailure,{phase:'headers',timeout:'deadline'});
    assert.deepEqual(error.downloadFailure,{phase:'integrity',status:200,timeout:'none'});
    assert.equal(error.downloadRetries,1);
    assert.equal(error.code,'INTEGRITY_MISMATCH');
    return true;
  });
  assert.equal(calls,2);
});

test('镜像重定向后正文读取超时记录 HTTP 状态，最多尝试三次',async t=>{
  const home=await temp(t);
  let calls=0;
  await assert.rejects(installLarkCli({home,platform:'linux',arch:'x64',fetchImpl:async()=>{
    if(++calls%2) return new Response(null,{status:302,headers:{location:'https://cdn.npmmirror.com/file'}});
    return new Response(new ReadableStream({start(c){c.error(Object.assign(Error('read'),{cause:{code:'UND_ERR_BODY_TIMEOUT'}}));}}));
  }}),error=>{
    assert.equal(error.name,'TimeoutError');
    assert.deepEqual(error.downloadFailure,{phase:'body',status:200,timeout:'transport'});
    assert.equal(error.downloadRetries,2);
    return true;
  });
  assert.equal(calls,6);
});
