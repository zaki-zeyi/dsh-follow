import { runLark } from './lark-cli.mjs';
import { classifyFeishuError } from './feishu-monitor.mjs';
import { defaultLarkAbsent } from './lark-launch.mjs';
import { installLarkCli, larkRelease, LARK_VERSION } from './lark-install.mjs';
import { ServiceError } from './service-error.mjs';

export const CLI_INSTALL = Object.freeze({
  documentationUrl: 'https://github.com/larksuite/cli#installation--quick-start',
  nodeUrl: 'https://nodejs.org/en/download',
  windowsCommand: `npx.cmd --yes @larksuite/cli@${LARK_VERSION} install`,
  unixCommand: `npx --yes @larksuite/cli@${LARK_VERSION} install`,
});

// Check the actual interface instead of imposing a version floor. In
// particular, older clients may print JSON but reject the explicit flag.
const requiredFlags = {
  status: ['json','verify'],
  login: ['json','scope','no-wait','device-code'],
};

async function bindingCompatibility(command, run) {
  for (const [subcommand, required] of Object.entries(requiredFlags)) {
    const {stdout,stderr} = await runLark(command, ['auth',subcommand,'--help'], {timeout:5000,maxBuffer:65536}, run);
    const help = [stdout,stderr].filter(Boolean).join('\n');
    const flags = new Set(Array.from(help.matchAll(/^[ \t]*(?:-\w,\s*)?--([a-z][a-z0-9-]*)\b/gm), m => m[1]));
    // Truncated or unrelated output must not trigger a download.
    if (!flags.has('help') || !required.some(flag => flags.has(flag))) return 'unavailable';
    if (!required.every(flag => flags.has(flag))) return 'incompatible';
  }
  return 'ready';
}

// Read-only probe. Never infer package absence from CLI stderr or an auth failure.
export async function inspectLarkCli(command = 'lark-cli', { run, platform = process.platform, arch = process.arch, absent = defaultLarkAbsent } = {}) {
  const managed = command === 'lark-cli' && Boolean(larkRelease(platform, arch));
  const common = { platform, install: CLI_INSTALL, autoInstallEligible: false,
    ...(managed ? { managed: true, expectedVersion: LARK_VERSION } : {}) };
  let checkingFlags = false;
  try {
    const response = await runLark(command, ['--version'], { timeout: 5000, maxBuffer: 16384 }, run);
    const version = /\b(?:v)?(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)/.exec(response.stdout ?? '')?.[1];
    if (!version) return { ...common, status: 'unavailable', code: 'CLI_INVALID_RESPONSE', message: 'CLI 已启动，但版本响应无法识别，请检查指定的命令或修复安装' };
    if (managed && version !== LARK_VERSION) return { ...common, status: 'unavailable', version,
      code: 'CLI_INVALID_RESPONSE', message: '工作台专用飞书 CLI 版本异常，应为 ' + LARK_VERSION + '，请检查专用目录后重试。' };
    checkingFlags = true;
    const status = await bindingCompatibility(command,run);
    if (status === 'incompatible') {
      const advice = managed ? '请检查工作台专用版本。' : '请更新指定的飞书 CLI 后重新检查。';
      return { ...common, status, version, code:'LARK_CLI_INCOMPATIBLE',
        message:'飞书 CLI '+version+' 缺少绑定所需的命令参数。'+advice };
    }
    if (status !== 'ready') return { ...common, status, version, code:'CLI_INVALID_RESPONSE',
      message:'无法确认飞书 CLI 的授权命令是否可用，请检查安装后重试。' };
    return { ...common, status: 'ready', code: 'OK', version, message: '飞书 CLI 可用；账号授权状态请在飞书绑定或连接检测中查看' };
  } catch (error) {
    const isDefault = command === 'lark-cli';
    const missing = !checkingFlags && error.code === 'ENOENT' && (!isDefault || absent({ platform, arch }));
    const autoInstallEligible = missing && managed;
    const classified = classifyFeishuError(error);
    const code = missing ? 'LARK_CLI_NOT_FOUND' : classified === 'CLI_NOT_FOUND' ? 'CLI_LAUNCH_FAILED' : classified;
    return { ...common, status: missing ? 'missing' : 'unavailable', code, autoInstallEligible,
      message: autoInstallEligible ? '首次使用飞书时会自动下载并校验工作台专用 CLI，保留本机已有版本。' : missing ? '未找到飞书 CLI，请检查指定路径或手动安装官方 CLI 后重新检测' : '飞书 CLI 无法正常启动，请检查安装、执行权限或超时后重新检测' };
  }
}

// Share the complete probe/install/recheck transaction across binding starts.
// Never memoize success or failure: a deliberate retry observes current state.
export function createBindingCliPreflight(command, inspect, install = installLarkCli, observe) {
  let pending;
  return () => pending ??= (async () => {
    const state = await inspect();
    if (state.status === 'ready') return state;
    const missing = state.status === 'missing' && state.code === 'LARK_CLI_NOT_FOUND';
    if (command !== 'lark-cli' || !missing || state.autoInstallEligible !== true) {
      throw Object.assign(new ServiceError(503, state.message), { code: state.code });
    }
    const started=Date.now();
    let checked, downloadResult, rechecked=false;
    const record=error=>{
      try { observe?.({downloadRetries:downloadResult?.retries ?? error?.downloadRetries,
        firstFailure:downloadResult?.firstFailure ?? error?.firstFailure,downloadFailure:error?.downloadFailure,compatibility:false,before:state.version,after:checked?.version,rechecked,duration:Date.now()-started},error); } catch {}
    };
    try {
      downloadResult=await install();
      rechecked=true;
      checked=await inspect();
      if (checked.status !== 'ready' || checked.version !== LARK_VERSION) throw Object.assign(new ServiceError(503, '已尝试安装飞书 CLI，但复检仍不可用；请检查本机安装后重试'), { code: 'LARK_CLI_INSTALL_CHECK_FAILED' });
      record();
      return checked;
    } catch (error) {
      record(error);
      if (rechecked) throw error;
      if (error?.installStep==='extractor') throw Object.assign(new ServiceError(503,'无法使用 Windows 系统解压工具 tar.exe，请修复系统组件后重新检测。'),
        {code:'LARK_CLI_INSTALL_FAILED',installStep:'extractor',installCode:error.code});
      throw Object.assign(new ServiceError(503, '飞书 CLI 自动安装失败。请确认运行 DSH 的机器能访问国内镜像 registry.npmmirror.com 和 cdn.npmmirror.com，并检查用户目录的写入权限后重试。'), { code:'LARK_CLI_INSTALL_FAILED', installStep:error?.installStep, installCode:error?.cause?.code ?? error?.code });
    }
  })().finally(() => { pending = undefined; });
}
