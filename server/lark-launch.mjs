import {existsSync, lstatSync} from 'node:fs';
import {resolve} from 'node:path';
import {homedir} from 'node:os';
function defaultPrefixes(platform, env, home, resolvePath) {
 const key=Object.keys(env).find(k=>k.toLowerCase()==='path');
 const path=env[key]??(platform==='win32'?'':'/usr/bin:/bin');
 return [resolvePath(home,'.local','bin'),...path.split(platform==='win32'?';':':').filter(Boolean),...(platform==='win32'&&env.APPDATA?[resolvePath(env.APPDATA,'npm')]:[])];
}
// ENOENT can also mean a missing interpreter or a broken symlink. A leftover
// Windows shim without its native exe is a repair case, not a fresh install.
export function defaultLarkAbsent({platform=process.platform,env=process.env,home=homedir(),resolvePath=resolve}={}) {
 const names=platform==='win32'?['lark-cli.exe','node_modules/@larksuite/cli/bin/lark-cli.exe','lark-cli.cmd','lark-cli.ps1','lark-cli.bat','lark-cli']:['lark-cli'];
 const prefixes=defaultPrefixes(platform,env,home,resolvePath);
 // POSIX execvp also searches cwd for explicit empty PATH components. Do not
 // install over a broken entry there, but do not prioritize it at launch.
 if(platform!=='win32' && env.PATH?.split(':').includes(''))prefixes.push('.');
 return prefixes.every(dir=>names.every(name=>{
  try {lstatSync(resolvePath(dir,name));return false;} catch(e){return e.code==='ENOENT'||e.code==='ENOTDIR';}
 }));
}
export function larkLaunch(command,args,{platform=process.platform,env=process.env,home=homedir(),isFile=existsSync,resolvePath=resolve}={}) {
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
