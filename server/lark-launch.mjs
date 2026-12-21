import {existsSync, lstatSync} from 'node:fs';
import {resolve} from 'node:path';
import {homedir} from 'node:os';
function defaultPrefixes(platform, env, home, resolvePath) {
 const key=Object.keys(env).find(k=>k.toLowerCase()==='path');
 const path=env[key]??(platform==='win32'?'':'/usr/bin:/bin');
 return [resolvePath(home,'.local','bin'),...path.split(platform==='win32'?';':':').filter(Boolean),...(platform==='win32'&&env.APPDATA?[resolvePath(env.APPDATA,'npm')]:[])];
}
function systemLaunch(command,args,{platform=process.platform,env=process.env,home=homedir(),isFile=existsSync,resolvePath=resolve}={}) {
 if (/\.[cm]?js$/i.test(command)) return {command:process.execPath,args:[command,...args]};
 const native=platform==='win32'&&!/\.exe$/i.test(command)&&(command==='lark-cli'||/(^|[\\/])lark-cli$/i.test(command)||/\.(cmd|ps1)$/i.test(command));
 if(!native){
  if(platform!=='win32'&&command==='lark-cli'){
   const executable=defaultPrefixes(platform,env,home,resolvePath).map(p=>resolvePath(p,'lark-cli')).find(isFile);
   if(executable)return{command:executable,args};
  }
  return{command,args};
 }
 const explicitPath=/[\\/]/.test(command);
 const shim=/\.(cmd|ps1)$/i.test(command);
 const shimDir=explicitPath&&shim?(resolvePath(command,'..')):null;
 const prefixes=shimDir?[shimDir]:defaultPrefixes(platform,env,home,resolvePath);
 const explicit=explicitPath&&!shim?[command+'.exe']:[];
 if(explicitPath&&!shim){if(isFile(explicit[0]))return{command:explicit[0],args};throw Object.assign(new Error('找不到 Lark CLI 指定可执行文件，请检查安装路径'),{code:'ENOENT'});}
 const exe=[...explicit,...prefixes.flatMap(p=>[resolvePath(p,'lark-cli.exe'),resolvePath(p,'node_modules/@larksuite/cli/bin/lark-cli.exe')])].find(isFile);
 if(!exe)throw Object.assign(new Error('找不到 Lark CLI 原生可执行文件，请安装官方 CLI 后重新检测'),{code:'ENOENT'});
 return{command:exe,args};
}

// This launcher is also copied into isolated agent sessions. Keep its lookup
// self-contained so every caller resolves the same CLI after a repair.
export const LARK_VERSION = '1.0.100';

// Pin by release and target, never by PATH, user CLI version or inode. Keep
// this mapping in the launcher copied to the agent alongside its config.
export function managedLarkDirectory({ platform = process.platform, arch = process.arch } = {}) {
  if (!['darwin', 'linux', 'win32'].includes(platform) ||
      !(['x64', 'arm64'].includes(arch) || (platform === 'linux' && arch === 'riscv64'))) return;
  return ['.local', 'share', 'dsh-follow', 'lark-cli', LARK_VERSION + '-' + platform + '-' + arch];
}

export function managedLarkPath(options = {}) {
  const parts = managedLarkDirectory(options);
  if (!parts) return;
  const { home = homedir(), platform = process.platform, resolvePath = resolve } = options;
  return resolvePath(home, ...parts, platform === 'win32' ? 'lark-cli.exe' : 'lark-cli');
}

export function defaultLarkAbsent(options = {}) {
  const path = managedLarkPath(options);
  if (!path) return false;
  try { lstatSync(path); return false; }
  catch (e) { return e.code === 'ENOENT'; }
}

export function larkLaunch(command, args, options = {}) {
  // A missing managed executable must produce ENOENT even with a working CLI
  // on PATH. Only an explicit override or unsupported target uses system lookup.
  const path = command === 'lark-cli' && managedLarkPath(options);
  if (!path) return systemLaunch(command, args, options);
  if (!(options.isFile ?? existsSync)(path)) {
    throw Object.assign(new Error('找不到 Lark CLI 工作台专用版本'), { code: 'ENOENT' });
  }
  if (!options.isFile && !lstatSync(path).isFile()) {
    throw Object.assign(new Error('工作台专用 CLI 必须是普通文件'), { code: 'EINVAL' });
  }
  return { command: path, args };
}
