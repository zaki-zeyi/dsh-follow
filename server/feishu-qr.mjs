import { accessSync } from 'node:fs';
import qrcode from 'qrcode';
import { isPolicyRestriction } from './feishu-policy.mjs';

// Call only after the personal or registration flow has validated the official URL.
// Never re-issue the login request to work around a local encoder failure.
export async function renderFeishuQr(binding, flow, args) {
  try {
    await binding.run(args, { cwd: flow.directory });
    accessSync(flow.qrPath);
    return 'cli';
  } catch (error) {
    const local = ['ENOENT','ETIMEDOUT','EPERM','EACCES','EPIPE','ERR_CHILD_PROCESS_STDIO_MAXBUFFER'].includes(error.code)
      || error.killed || /unknown (command|subcommand|flag)|unsupported command|timed out/i.test(error.stderr ?? '');
    if (!local || isPolicyRestriction(error) || flow.controller?.signal.aborted) throw error;
    const bytes = await qrcode.toBuffer(flow.url, { type:'png', width:320, margin:4 });
    if (flow.controller?.signal.aborted || flow.expires <= Date.now()) throw error;
    flow.qrBytes=bytes;
    return 'local';
  }
}
