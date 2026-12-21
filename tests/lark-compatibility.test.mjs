import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { inspectLarkCli, createBindingCliPreflight } from '../server/lark-setup.mjs';
import { managedLarkDirectory, larkLaunch } from '../server/lark-launch.mjs';
import { installLarkCli, LARK_VERSION } from '../server/lark-install.mjs';
import { FeishuBinding } from '../server/feishu-binding.mjs';
import { classifyFeishuError, verificationTransportCode } from '../server/feishu-monitor.mjs';

const code = 'LARK_CLI_INCOMPATIBLE';
const flags = { status:['verify','json'], login:['device-code','no-wait','json','scope'] };
const help = names => 'Flags:\n  -h, --help   help\n'+names.map(n=>'      --'+n+'   option').join('\n');
const oldHelp = help(['verify'])+' (requires network)\n';
const unknown = 'Error: unknown flag: --json\nUsage:\n  lark-cli auth status [flags]\n'+oldHelp;
function cli(version, overrides={}) {
  return async (_cmd,args) => {
    if (args[0]==='--version') return {stdout:'lark-cli version '+version};
    const [auth,cmd,option]=args;
    assert.equal(auth,'auth'); assert.equal(option,'--help');
    if (overrides[cmd] instanceof Error) throw overrides[cmd];
    return {stdout:overrides[cmd] ?? help(flags[cmd])};
  };
}

test('显式指定的飞书 CLI 按能力检查，旧版不兼容时提示手动更新', async()=>{
  const check=run=>inspectLarkCli('custom-cli',{run,platform:'win32',arch:'x64'});
  const before=await check(cli('1.0.45',{status:oldHelp}));
  assert.equal(before.status,'incompatible');assert.equal(before.code,code);assert.equal(before.autoInstallEligible,false);
  assert.match(before.message,/1\.0\.45/);
  for (const [cmd,names] of Object.entries(flags)) for (const flag of names) {
    const partial=help(names.filter(n=>n!==flag))+'\n  This mentions --'+flag+' without declaring it';
    assert.equal((await check(cli('1.2.0',{[cmd]:partial}))).code,code);
  }
  for (const version of ['1.0.45','1.0.100','1.0.101']) {
    const result=await check(cli(version));
    assert.equal(result.status,'ready');assert.equal(result.autoInstallEligible,false);
  }
});

test('显式命令、不支持的平台、帮助输出异常和启动中断不触发安装',async()=>{
  const old=cli('1.0.45',{status:oldHelp});
  for (const [command,arch,run] of [
    ['/tool/lark-cli','x64',old],['lark-cli','ia32',old],
    ['lark-cli','x64',cli('1.0.45',{status:'not help'})],
    ...['ENOENT','EACCES','ETIMEDOUT'].map(code=>['lark-cli','x64',cli('1.0.45',{login:Object.assign(Error('SECRET'),{code})})]),
  ]) {
    let installs=0;
    const inspect=()=>inspectLarkCli(command,{run,platform:'win32',arch,absent:()=>true});
    const result=await inspect();
    assert.equal(result.autoInstallEligible,false);assert.doesNotMatch(JSON.stringify(result),/SECRET/);
    await assert.rejects(createBindingCliPreflight(command,inspect,async()=>installs++)(),{status:503});
    assert.equal(installs,0);
  }
});

test('安装前后独立探测，多个绑定请求只安装一次，复检不通过不能扫码',async()=>{
  let installed=false, installs=0, checks=0;
  const inspect=async()=>{checks++;return inspectLarkCli('lark-cli',{platform:'win32',arch:'x64',
    absent:()=>true,run:installed?cli(LARK_VERSION):async()=>{throw Object.assign(Error('not installed'),{code:'ENOENT'});}});};
  const ensure=createBindingCliPreflight('lark-cli',inspect,async()=>{
    installs++;installed=true;
  });
  const results=await Promise.all([ensure(),ensure()]);
  assert.equal(installs,1);assert.equal(checks,2);assert.equal(results[0].version,LARK_VERSION);
  installed=false;
  await assert.rejects(createBindingCliPreflight('lark-cli',inspect,async()=>{})(),{code:'LARK_CLI_INSTALL_CHECK_FAILED'});
});

test('命令参数与帮助文本不参与错误分类，连接探测、授权状态和日志一致',async t=>{
  const logs=[];
  const error=Object.assign(Error('Command failed: lark-cli auth status --json --verify\n'+unknown),{code:1,stderr:unknown});
  const binding=new FeishuBinding({run:async()=>{throw error;},store:{setting:()=>undefined,runtimeLog:(_,data)=>logs.push(data)}});
  t.after(()=>binding.close());
  assert.equal((await binding.status()).code,code);
  assert.equal((await binding.connectionMonitor.check()).checks[0].code,code);
  assert.ok(logs.some(row=>row.phase==='identity_check' && row.code===code));
  assert.ok(logs.every(row=>row.code!=='NETWORK_ERROR'));
  assert.equal(verificationTransportCode(error),undefined);
  for (const [stderr,expected] of [
    ['{"error":{"type":"config","subtype":"not_configured"}}','CLI_NOT_CONFIGURED'],
    ['scope missing','PERMISSION_DENIED'],['insufficient_scope','PERMISSION_DENIED'],['forbidden','PERMISSION_DENIED'],
    ['getaddrinfo ENOTFOUND open.feishu.cn','NETWORK_ERROR'],['context deadline exceeded: timeout','TIMEOUT'],
    ['unknown flag: --scope',code],['{"error":{"code":21001}}','FEISHU_POLICY_RESTRICTED'],
    ['unexpected failure\nUsage:\nlark-cli\n'+oldHelp,'UNKNOWN_ERROR'],
  ]) assert.equal(classifyFeishuError({message:'Command failed: lark-cli auth login --scope abc\n'+stderr,stderr}),expected);
});

test('工作台始终使用专用版本，保留用户 bin 和 npm 安装，用户升级或删除全局 CLI 不影响使用',async t=>{
  const root=await mkdtemp(join(tmpdir(),'飞书 CLI 兼容 '));
  t.after(()=>rm(root,{recursive:true,force:true}));
  for (const platform of ['win32','darwin','linux']) {
    const home=join(root,platform),env={PATH:join(home,'npm-global')};
    const options={home,platform,arch:'x64',env};
    const name=platform==='win32'?'lark-cli.exe':'lark-cli';
    const folder=platform==='win32'?join(env.PATH,'node_modules/@larksuite/cli/bin'):join(home,'.local/bin');
    await mkdir(folder,{recursive:true});
    const source=join(folder,name);
    await writeFile(source,'original');
    const launch=command=>larkLaunch(command,[],options).command;
    assert.throws(()=>launch('lark-cli'),{code:'ENOENT'});
    const dir=join(home,...managedLarkDirectory(options));
    await mkdir(dir,{recursive:true});await writeFile(join(dir,name),'verified');
    assert.equal(launch('lark-cli'),join(dir,name));
    assert.equal(launch(source),source);
    assert.equal(await readFile(source,'utf8'),'original');
    await writeFile(source,'manually upgraded');
    assert.equal(launch('lark-cli'),join(dir,name));
    await rm(source);
    assert.equal(launch('lark-cli'),join(dir,name));
  }
});

test('兼容包校验失败保留原程序，不激活失败的副本',async t=>{
  const home=await mkdtemp(join(tmpdir(),'lark-cli-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const bin=join(home,'.local','bin'),options={home,platform:'linux',arch:'x64'};
  await mkdir(bin,{recursive:true});
  const original=join(bin,'lark-cli');await writeFile(original,'original');
  await assert.rejects(installLarkCli({...options,fetchImpl:async()=>new Response('invalid')}),
    {code:'INTEGRITY_MISMATCH'});
  assert.throws(()=>larkLaunch('lark-cli',[],options),{code:'ENOENT'});
  assert.equal(larkLaunch(original,[],options).command,original);
  assert.equal(await readFile(original,'utf8'),'original');
});

test('发起授权时同样区分参数、配置和权限错误，返回固定提示',async t=>{
  for (const [stderr,expected,advice] of [
    ['unknown flag: --json',code,/不支持绑定/],
    ['{"error":{"subtype":"not_configured"}}','CLI_NOT_CONFIGURED',/尚未配置/],
    ['insufficient_scope','PERMISSION_DENIED',/权限/],
  ]) {
    const binding=new FeishuBinding({run:async()=>{throw Object.assign(Error('Command failed: lark-cli auth login --scope SECRET\n'+stderr),{stderr});}});
    t.after(()=>binding.close());
    binding.status=async()=>({available:true,bound:false});
    await assert.rejects(binding.start(),error=>{
      assert.equal(error.code,expected);
      assert.match(error.message,advice);assert.doesNotMatch(error.message,/SECRET/);
      return true;
    });
  }
});
