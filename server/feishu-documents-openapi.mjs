import { setTimeout as delay } from 'node:timers/promises';
import { documentToken, escapeXml, plainXml } from './queued-save-documents.mjs';
import { ServiceError } from './service-error.mjs';

const origin = 'https://open.feishu.cn';
const docsPath = '/open-apis/docs_ai/v1';
const tokenPattern = /^[\w-]{1,200}$/;
const unauthorizedCodes = new Set([99991663, 99991668, 99991672, 99991677, 99991679]);
const unconfirmedResults = new Set(['failed', 'partial_success']);
const confirmedData = data => data && typeof data === 'object' && !Array.isArray(data) &&
  !unconfirmedResults.has(String(data.result ?? '').trim().toLowerCase());

function unconfirmed() {
  return new ServiceError(503, '飞书操作暂未确认，平台将重新核对');
}

function rejected(status, message) {
  return Object.assign(new ServiceError(status, message), { definitelyRejected: true });
}

function formatValue(format) {
  if (format !== 'xml' && format !== 'markdown') throw rejected(400, '不支持的飞书文档格式');
  return format;
}

function targetPath(url) {
  const token = documentToken(url);
  if (!tokenPattern.test(token ?? '')) throw rejected(400, '无效的飞书文档链接');
  return `/documents/${token}`;
}

// Content transport only. The caller supplies the verified user authorization
// for the requested application snapshot; never substitute an app/bot token.
// Drive listing and file uploads, persistent OAuth, and job recovery belong to
// the respective callers and must be connected before replacing the legacy path.
export class FeishuDocumentsOpenApi {
  constructor(getUserAccessToken, { fetch = globalThis.fetch, timeout = 20_000 } = {}) {
    this.getUserAccessToken = getUserAccessToken;
    this.fetch = fetch;
    this.timeout = timeout;
  }

  async #authorize(app, signal) {
    try {
      const token = await this.getUserAccessToken(app, signal);
      if (typeof token === 'string' && token.length && !/[^\x21-\x7e]/.test(token)) return token;
    } catch (error) {
      if (error?.status !== 428) throw rejected(503, '无法检查飞书授权，请稍后重试');
    }
    throw rejected(428, '请恢复原飞书账号的授权后重试保存');
  }

  async #request(token, method, path, signal, body) {
    let response, envelope;
    try {
      response = await this.fetch(origin + docsPath + path, {
        method, signal, redirect: 'error',
        headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (response.ok) envelope = await response.json();
    } catch {
      // Do not expose raw network errors or remote bodies, which can contain credentials or content.
      throw unconfirmed();
    }
    if (response.status === 401 || response.status === 403 || unauthorizedCodes.has(envelope?.code)) {
      throw rejected(428, '请恢复原飞书账号的授权后重试保存');
    }
    if (envelope?.code !== 0 || !confirmedData(envelope.data)) throw unconfirmed();
    return envelope.data;
  }

  async create(app, parent, title, content, format = 'xml') {
    if (parent && !tokenPattern.test(parent)) throw rejected(400, '无效的飞书文件夹 ID');
    const data = {
      format: formatValue(format), content: `<title>${escapeXml(title)}</title>${content ? `\n${content}` : ''}`,
      ...(parent ? { parent_token: parent } : { parent_position: 'my_library' }), extra_param: '{"open_create_async":true}',
    };
    const signal = AbortSignal.timeout(this.timeout), token = await this.#authorize(app, signal);
    let created = await this.#request(token, 'POST', '/documents', signal, data);
    if (Object.hasOwn(created, 'task')) created = await this.#waitForCreate(token, created.task, signal);
    const doc = created.document;
    if (documentToken(doc?.url)) return doc.url;
    if (!doc?.url && tokenPattern.test(doc?.document_id ?? '')) return `https://www.feishu.cn/docx/${doc.document_id}`;
    throw unconfirmed();
  }

  async #waitForCreate(token, task, signal) {
    const id = task?.task_id;
    if (!tokenPattern.test(id ?? '')) throw unconfirmed();
    try {
      while (true) {
        const status = String(task.status ?? '').trim().toLowerCase();
        if (status === 'succeeded') {
          const result = JSON.parse(task.result?.create_document);
          if (!confirmedData(result)) break;
          return result;
        }
        if (status && status !== 'processing') break;
        task = (await this.#request(token, 'GET', `/async_tasks/${id}`, signal)).task;
        if (!task || (task.task_id && task.task_id !== id)) break;
        if (!task.status || String(task.status).trim().toLowerCase() === 'processing') {
          await delay(Math.max(100, Math.min(10_000, Number(task.poll_after_ms) || 3000)), undefined, { signal });
        }
      }
    } catch { /* A failed status read never proves that the accepted write was rejected. */ }
    throw unconfirmed();
  }

  async read(app, url, format = 'xml') {
    const path = targetPath(url), data = {
      format: formatValue(format), export_option: { export_block_id: format === 'xml', export_style_attrs: false, export_cite_extra_data: false },
    };
    const signal = AbortSignal.timeout(this.timeout), token = await this.#authorize(app, signal);
    const doc = (await this.#request(token, 'POST', `${path}/fetch`, signal, data)).document;
    if (typeof doc?.content !== 'string') throw unconfirmed();
    return { content: doc.content, revision: doc.revision_id, id: doc.document_id,
      title: doc.title ?? plainXml(/<title(?:\s[^>]*)?>([\s\S]*?)<\/title>/.exec(doc.content)?.[1] ?? '') };
  }

  async update(app, url, revision, content, anchor, replace = false) {
    const path = targetPath(url);
    if (!Number.isSafeInteger(revision) || revision < 1) throw rejected(503, '飞书未返回可用于更新的文档版本');
    if (anchor && !tokenPattern.test(anchor)) throw rejected(400, '无效的飞书文档块 ID');
    // Whole-document overwrite can also replace the title. Do not expose it
    // until the index fallback can be expressed as a scoped block update.
    if (replace && !anchor) throw rejected(409, '无法定位飞书文档块，未覆盖原文档');
    const data = {
      format: 'xml', command: replace ? 'block_replace' : 'block_insert_after',
      revision_id: revision, content, block_id: anchor || '-1',
    };
    const signal = AbortSignal.timeout(this.timeout), token = await this.#authorize(app, signal);
    // revision_id is a base revision, not a guarantee that the API rejects a
    // stale write. The caller must still serialize and reconcile updates.
    await this.#request(token, 'PUT', path, signal, data);
  }
}
