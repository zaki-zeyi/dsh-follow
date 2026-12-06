import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { FeishuDocumentsOpenApi } from '../server/feishu-documents-openapi.mjs';
import { FeishuOpenApiAuth, isFeishuOpenApiAppId } from '../server/feishu-openapi-auth.mjs';

const scope = 'auth:user.id:read contact:user.basic_profile:readonly docx:document:create docx:document:readonly docx:document:write_only offline_access';
const result = (code, phase) => ({ code, phase });
function fail(code, phase) { throw result(code, phase); }

function folderId(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port && /(^|\.)feishu\.cn$/.test(url.hostname)) {
      return /^\/drive\/folder\/([A-Za-z0-9_-]{1,200})\/?$/.exec(url.pathname)?.[1];
    }
  } catch {}
}

export async function runFeishuOpenApiSmoke({ appId, appSecret, folderUrl, showAuthorization, confirmWrite,
  fetch = globalThis.fetch, wait, now } = {}) {
  const parent = folderId(folderUrl);
  if (!parent) fail('INVALID_TEST_APP_OR_FOLDER', 'input');
  let auth;
  try { auth = new FeishuOpenApiAuth({ appId, appSecret, fetch, wait, now }); }
  catch { fail('INVALID_TEST_APP_OR_FOLDER', 'input'); }

  const authorization = await auth.begin(scope);
  const { url, userCode } = authorization;
  await showAuthorization({ url, userCode });
  const grant = await auth.complete(authorization);
  const { openId } = await auth.getUserInfo(grant.accessToken);
  const refreshed = await auth.refresh(grant.refreshToken);
  await auth.verifySameOwner(refreshed.accessToken, openId);
  if (!await confirmWrite()) return result('WRITE_NOT_CONFIRMED', 'confirm');

  const docs = new FeishuDocumentsOpenApi(() => refreshed.accessToken, { fetch });
  const id = randomUUID(), first = `Smoke start ${id}`, second = `Smoke append ${id}`;
  const title = `行研 OpenAPI 验收 ${id}`;
  let phase = 'create';
  try {
    const document = await docs.create({ appId, ownerOpenId: openId }, parent, title, `<h1>${first}</h1>`);
    const app = { appId, ownerOpenId: openId };
    phase = 'read';
    const before = await docs.read(app, document);
    if (before.title !== title || !before.content.includes(first) || !Number.isSafeInteger(before.revision) || before.revision < 1) {
      fail('INITIAL_CONTENT_UNCONFIRMED', phase);
    }
    phase = 'append';
    await docs.update(app, document, before.revision, `<p>${second}</p>`);
    phase = 'readback';
    const after = await docs.read(app, document);
    if (after.title !== title || !after.content.includes(first) || after.content.split(second).length !== 2 || !(after.revision > before.revision)) {
      fail('UPDATED_CONTENT_UNCONFIRMED', phase);
    }
    return result('PASS', 'readback');
  } catch (error) {
    // Never repeat an ambiguous create/write. Keep the document for human inspection.
    return { ...result(error?.status === 428 ? 'DOCUMENT_PERMISSION_REJECTED' : 'CHECK_TEST_FOLDER', phase), title };
  }
}

async function prompt(question, hidden = false) {
  const output = hidden ? new Writable({ write(_chunk, _encoding, done) { done(); } }) : process.stdout;
  const terminal = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  const cancelled = new AbortController();
  terminal.once('SIGINT', () => cancelled.abort());
  if (hidden) process.stdout.write(question);
  try { return await terminal.question(hidden ? '' : question, { signal: AbortSignal.any([cancelled.signal, AbortSignal.timeout(120_000)]) }); }
  finally { terminal.close(); if (hidden) process.stdout.write('\n'); }
}

async function main() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    process.stdout.write('请在只有你能看到的本机终端运行，不使用管道、后台任务或共享终端。\n');
    return 1;
  }
  const [appId, folderUrl, ...rest] = process.argv.slice(2);
  if (rest.length || !isFeishuOpenApiAppId(appId) || !folderId(folderUrl)) {
    process.stdout.write('用法：node scripts/feishu-openapi-smoke.mjs <测试AppID> <飞书测试文件夹链接>\n');
    return 1;
  }
  let summary;
  try {
    const appSecret = await prompt('测试应用 App Secret（输入不显示）：', true);
    summary = await runFeishuOpenApiSmoke({ appId, folderUrl, appSecret,
      showAuthorization({ url, userCode }) {
        process.stdout.write(`用自己的浏览器打开飞书官方页面，以测试账号完成扫码：\n${url}\n${userCode ? `页面如需授权码，请输入：${userCode}\n` : ''}`);
      },
      confirmWrite: async () => (await prompt('身份和续期已确认。在指定测试目录创建一份空白验收文档并写入两条合成标记？[y/N] ')).trim().toLowerCase() === 'y',
    });
  } catch (error) {
    // Do not print stacks, URLs, headers, response bodies, or the token pair.
    summary = { phase: typeof error?.phase === 'string' ? error.phase : 'local', code: typeof error?.code === 'string' ? error.code : 'STOPPED' };
  }
  if (summary.title) process.stdout.write(`请先在测试目录核对「${summary.title}」，不要盲目重跑。\n`);
  process.stdout.write(`验收结果（只需回传这一行）：${summary.phase} ${summary.code}\n`);
  return summary.code === 'PASS' ? 0 : 1;
}

function isMain(entry) {
  try { return Boolean(entry) && realpathSync.native(entry) === realpathSync.native(fileURLToPath(import.meta.url)); }
  catch { return false; }
}

if (isMain(process.argv[1])) process.exitCode = await main();
