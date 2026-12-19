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

// Read-only probe. Never infer package absence from CLI stderr or an auth failure.
export async function inspectLarkCli(command = 'lark-cli', { run, platform = process.platform, arch = process.arch, absent = defaultLarkAbsent } = {}) {
  const common = { platform, install: CLI_INSTALL, autoInstallEligible: false };
  try {
    const response = await runLark(command, ['--version'], { timeout: 5000, maxBuffer: 16384 }, run);
    const version = /\b(?:v)?(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)/.exec(response.stdout ?? '')?.[1];
    if (!version) return { ...common, status: 'unavailable', code: 'CLI_INVALID_RESPONSE', message: 'CLI 已启动，但版本响应无法识别，请检查指定的命令或修复安装' };
    return { ...common, status: 'ready', code: 'OK', version, message: '飞书 CLI 可用；账号授权状态请在飞书绑定或连接检测中查看' };
  } catch (error) {
    const isDefault = command === 'lark-cli';
    const missing = error.code === 'ENOENT' && (!isDefault || absent({ platform }));
    const autoInstallEligible = Boolean(missing && isDefault && larkRelease(platform, arch));
    const classified = classifyFeishuError(error);
    const code = missing ? 'LARK_CLI_NOT_FOUND' : classified === 'CLI_NOT_FOUND' ? 'CLI_LAUNCH_FAILED' : classified;
    return { ...common, status: missing ? 'missing' : 'unavailable', code, autoInstallEligible,
      message: autoInstallEligible ? '未找到默认飞书 CLI，开始绑定时将自动安装官方固定版本' : missing ? '未找到飞书 CLI，请检查指定路径或手动安装官方 CLI 后重新检测' : '飞书 CLI 无法正常启动，请检查安装、执行权限或超时后重新检测' };
  }
}

// Share the complete probe/install/recheck transaction across binding starts.
// Never memoize success or failure: a deliberate retry observes current state.
export function createBindingCliPreflight(command, inspect, install = installLarkCli) {
  let pending;
  return () => pending ??= (async () => {
    const state = await inspect();
    if (state.status === 'ready') return state;
    if (command !== 'lark-cli' || state.status !== 'missing' || state.code !== 'LARK_CLI_NOT_FOUND' || state.autoInstallEligible !== true) {
      throw Object.assign(new ServiceError(503, state.message), { code: state.code });
    }
    try { await install(); } catch (error) {
      throw Object.assign(new ServiceError(503, '飞书 CLI 自动安装失败。请确认运行 DSH 的机器能访问国内镜像 registry.npmmirror.com 和 cdn.npmmirror.com，并检查用户目录的写入权限后重试。'), { code:'LARK_CLI_INSTALL_FAILED', installStep:error?.installStep, installCode:error?.cause?.code ?? error?.code });
    }
    const checked = await inspect();
    if (checked.status !== 'ready') throw Object.assign(new ServiceError(503, '已尝试安装飞书 CLI，但复检仍不可用；请检查本机安装后重试'), { code: 'LARK_CLI_INSTALL_CHECK_FAILED' });
    return checked;
  })().finally(() => { pending = undefined; });
}
