import { z } from 'zod';
export const applicationSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('default') }).strict(),
  z.object({ mode: z.literal('custom'), appId: z.string().trim().regex(/^cli_[A-Za-z0-9]{5,100}$/, '请填写有效的飞书 App ID'), appSecret: z.string().trim().max(512).refine(v => !v || /^[\x21-\x7e]+$/.test(v), '请填写有效的 App Secret').optional() }).strict(),
]);
// Only QR registration establishes an app-scoped owner. A default CLI
// profile or a manually configured App ID/secret is not a private-chat binding.
export function isRegisteredFeishuApplication(app) {
  return app?.mode === 'custom'
    && typeof app.appId === 'string' && /^cli_[A-Za-z0-9]{5,100}$/.test(app.appId)
    && typeof app.profile === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(app.profile)
    && typeof app.ownerOpenId === 'string' && /^ou_[A-Za-z0-9_-]{1,120}$/.test(app.ownerOpenId);
}
export const privateMessageScope = 'im:message.p2p_msg:readonly';
export const privateMessageEvent = 'im.message.receive_v1';

export function cliFor(application, meta) {
  const quoted = value => process.platform === 'win32' ? "'" + value.replaceAll('\\', '/').replaceAll("'", "''") + "'" : "'" + value.replaceAll("'", "'\\''") + "'";
  const command = meta?.larkClientPath ? `node ${quoted(meta.larkClientPath)}` : 'lark-cli';
  if (!application?.profile) return command;
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(application.profile)) throw new Error('飞书应用配置无效');
  return `${command} --profile ${application.profile}`;
}
