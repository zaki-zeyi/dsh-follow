import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { posix, isAbsolute } from 'node:path';
import { ServiceError } from './service-error.mjs';

const base = 'https://open.feishu.cn/open-apis/drive/v1';
const idPattern = /^[A-Za-z0-9_-]{1,200}$/;
const isId = value => typeof value === 'string' && idPattern.test(value);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isOpaque = value => typeof value === 'string' && /^[\x21-\x7e]{1,4096}$/.test(value);
const pageSize = 200;
const maxPages = 100;
const singleUploadBytes = 20 * 1024 * 1024;
const maxUploadBytes = 100 * 1024 * 1024; // Same ceiling as internal-materials.mjs.
const documentTypes = new Set(['docx', 'doc', 'wiki']);
const metadataTypes = new Set([...documentTypes, 'file', 'folder']);
const renameTypes = new Set(['docx', 'file', 'folder']);
// The deletion consumers accept legacy /docs/ links as doc, plus docx, file and folder.
const trashTypes = new Set(['doc', 'docx', 'file', 'folder']);
const trashStatuses = new Set(['success', 'fail', 'process']);
const authCodes = new Set([99991661, 99991663, 99991668, 99991671, 99991672, 99991676, 99991677, 99991679]);
const invalidCodes = new Set([9499, 981002, 1061002, 1062009, 99992402]);

const errorFor = (status, code, message, definitelyRejected = false) => Object.assign(
  new ServiceError(status, message), { code, definitelyRejected },
);
const invalid = message => errorFor(400, 'FEISHU_DRIVE_INVALID_INPUT', message, true);
const reauthorize = () => errorFor(428, 'FEISHU_DRIVE_REAUTHORIZE', '请恢复原飞书应用和账号的授权后重试', true);
const denied = () => errorFor(403, 'FEISHU_DRIVE_PERMISSION_DENIED', '当前飞书账号没有目标资源的操作权限', true);
const missing = () => errorFor(404, 'FEISHU_DRIVE_NOT_FOUND', '飞书目标资源不存在或已删除', true);
const unconfirmed = () => errorFor(503, 'FEISHU_DRIVE_UNCONFIRMED', '飞书操作暂未确认，请先核对结果');
const incomplete = () => errorFor(503, 'FEISHU_DRIVE_LIST_INCOMPLETE', '飞书目录未完整读取，请重新核对');
const localFileError = () => invalid('无法读取原始资料文件，未完成飞书上传');

function rejectedResponse(status, code) {
  // A server-side failure (including an HTTP 5xx with a contradictory body) is not
  // proof that a non-idempotent write failed. Unknown Feishu business codes aren't either.
  if (status >= 500) return unconfirmed();
  if (code === 981004 || code === 1061004) return denied();
  if (status === 401 || status === 403 || authCodes.has(code)) return reauthorize();
  if (status === 400 || status === 422 || invalidCodes.has(code)) return invalid('飞书拒绝了云盘操作参数');
  if (status === 404 || [981003, 1061007, 1061044].includes(code)) return missing();
  if (status === 413 || code === 1061043) return errorFor(413, 'FEISHU_DRIVE_FILE_TOO_LARGE', '文件超出飞书上传大小限制', true);
  if (status === 429 || code === 99991400) return errorFor(429, 'FEISHU_DRIVE_RATE_LIMIT', '飞书操作过于频繁，请稍后重试', true);
  return unconfirmed();
}

function rejectedTrashResponse(status, code) {
  // DELETE can report an internal error/timeout (1061001) with HTTP 400.
  // An "already deleted" reply (1061007) also leaves absence to the caller.
  if (status >= 500 || [1061003, 1061007, 1065200].includes(code)) return unconfirmed();
  if (code === 1061005) return reauthorize();
  if ([1062501, 1062502, 1062524, 1062535, 1064510, 1064511].includes(code)) return denied();
  return rejectedResponse(undefined, code);
}

const stopped = () => errorFor(503, 'FEISHU_DRIVE_ABORTED', '已停止，未发起此飞书请求', true);
function active(signal) {
  if (signal?.aborted) throw stopped();
}

async function waitForAuthorization(work, signal) {
  let abort;
  const interrupted = new Promise((_, reject) => {
    abort = () => reject(stopped());
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([work, interrupted]); }
  finally { signal.removeEventListener('abort', abort); }
}

function folderToken(parent, rootAllowed) {
  if (isId(parent) || rootAllowed && parent === '') return parent;
  throw invalid('无效的飞书文件夹 ID');
}

function checkedName(value, limit) {
  if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f\x7f]/.test(value) || Buffer.byteLength(value) > limit) {
    throw invalid('无效的飞书资源名称');
  }
  return value;
}

const resourcePaths = new Map([
  ['docx', 'docx'], ['docs', 'doc'], ['doc', 'doc'], ['wiki', 'wiki'], ['file', 'file'], ['drive/file', 'file'],
  ['drive/folder', 'folder'], ['sheets', 'sheet'], ['base', 'bitable'], ['bitable', 'bitable'], ['mindnote', 'mindnote'], ['slides', 'slides'],
]);

function resourceLink(raw) {
  if (typeof raw !== 'string' || raw.length > 4096 || /[\x00-\x20\x7f\\]/.test(raw)) return;
  // Only direct resource paths on official HTTPS origins. Do not expose or forward
  // upstream query/fragment credentials, nor use an upstream URL as a fetch target.
  const parts = /^https:\/\/([a-z0-9.-]+)\/([a-z]+(?:\/[a-z]+)?)\/([A-Za-z0-9_-]{1,200})\/?(?:[?#].*)?$/i.exec(raw);
  if (!parts || !/^(?:[a-z0-9-]+\.)*(?:feishu\.cn|larksuite\.com)$/i.test(parts[1])) return;
  const [, host, kind, token] = parts;
  const type = resourcePaths.get(kind);
  if (type) return { type, token, url: `https://${host.toLowerCase()}/${kind}/${token}` };
}

function matchingLink(raw, token, type) {
  const link = resourceLink(raw);
  return link?.type === type && link.token === token ? link.url : undefined;
}

function listedFile(file) {
  if (!isObject(file) || !isId(file.token) || typeof file.type !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(file.type) ||
      typeof file.name !== 'string' || !file.name.trim()) throw incomplete();
  const { token, type, name } = file;
  const result = { token, type, name };
  if (file.shortcut_info != null) {
    const { target_token, target_type } = file.shortcut_info;
    if (type !== 'shortcut' || !isId(target_token) || typeof target_type !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(target_type)) throw incomplete();
    result.shortcut_info = { target_token, target_type };
  }
  const url = matchingLink(file.url, result.shortcut_info?.target_token ?? token, result.shortcut_info?.target_type ?? type);
  if (url) result.url = url;
  if (isId(file.parent_token) || file.parent_token === '') result.parent_token = file.parent_token;
  if (isId(file.owner_id)) result.owner_id = file.owner_id;
  for (const field of ['created_time', 'modified_time']) {
    if (typeof file[field] === 'string' && /^\d{1,16}$/.test(file[field])) result[field] = file[field];
  }
  return result;
}

function fileExtension(name) {
  const baseName = posix.basename(name);
  return baseName.lastIndexOf('.') > 0 ? posix.extname(baseName) : '';
}

// A FileHandle and bounded reads prevent buffering an entire multipart upload or
// reading past the approved file size if the file grows after it was opened.
async function fileBytes(file, position, length, signal) {
  const buffer = Buffer.allocUnsafe(length);
  for (let offset = 0; offset < length;) {
    active(signal);
    let bytesRead;
    try { ({ bytesRead } = await file.read(buffer, offset, length - offset, position + offset)); }
    catch { throw localFileError(); }
    if (!bytesRead) throw localFileError();
    offset += bytesRead;
  }
  return new Blob([buffer]);
}

async function checkFile(file, initial) {
  let current;
  try { current = await file.stat({ bigint: true }); } catch { throw localFileError(); }
  if (current.size !== initial.size || current.mtimeNs !== initial.mtimeNs || current.ctimeNs !== initial.ctimeNs) throw localFileError();
}

function uploadForm(fields, blob, title) {
  const form = new FormData();
  for (const [field, value] of Object.entries(fields)) form.set(field, String(value));
  form.set('file', blob, title);
  return form;
}

// Official contracts: larksuite/cli Drive catalog and Drive upload/update-title
// shortcuts, and larksuite/oapi-sdk-go service/drive/v1. The caller supplies the
// verified user grant for this application snapshot and persists write intents.
export class FeishuDriveOpenApi {
  constructor(getUserAccessToken, { fetch = globalThis.fetch, timeout } = {}) {
    this.getUserAccessToken = getUserAccessToken;
    this.fetch = fetch;
    this.timeout = timeout ?? 20_000;
    this.uploadTimeout = timeout ?? 120_000;
  }

  async #authorize(app, callerSignal, timeout = this.timeout) {
    const deadline = AbortSignal.timeout(timeout);
    const signal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline;
    active(signal);
    let token;
    try { token = await waitForAuthorization(this.getUserAccessToken(app, signal), signal); }
    catch (error) {
      active(signal);
      if (error?.status === 428) throw reauthorize();
      throw errorFor(503, 'FEISHU_DRIVE_AUTH_UNAVAILABLE', '暂时无法检查飞书用户授权', true);
    }
    active(signal);
    if (!isOpaque(token)) throw reauthorize();
    return { token, signal };
  }

  async #request(context, method, path, { query, json, form, emptyData = false, classifyError = rejectedResponse } = {}) {
    const { token, signal } = context;
    const url = base + path + (query ? '?' + new URLSearchParams(query) : '');
    const body = form ?? (json === undefined ? undefined : JSON.stringify(json));
    active(signal);
    let response, envelope;
    try {
      response = await this.fetch(url, {
        method, signal, redirect: 'error',
        headers: { Authorization: `Bearer ${token}`, ...(json === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body }),
      });
      try { envelope = await response.json(); } catch { /* Only safe status codes may prove rejection. */ }
    } catch { throw unconfirmed(); }
    if (!response?.ok || envelope?.code !== 0) throw classifyError(response?.status, envelope?.code);
    if (isObject(envelope.data)) return envelope.data;
    if (emptyData && (envelope.data === undefined || envelope.data === null)) return {};
    throw unconfirmed();
  }

  async #list(context, parent) {
    const files = [], seenPages = new Set(), seenFiles = new Set();
    let cursor;
    for (let page = 0; page < maxPages; page++) {
      const data = await this.#request(context, 'GET', '/files', {
        query: { folder_token: parent, page_size: pageSize, ...(cursor === undefined ? {} : { page_token: cursor }) },
      });
      if (!Array.isArray(data.files)) throw incomplete();
      for (const file of data.files) {
        const entry = listedFile(file), key = `${entry.type}:${entry.token}`;
        if (seenFiles.has(key) || parent && entry.parent_token && entry.parent_token !== parent) throw incomplete();
        seenFiles.add(key);
        files.push(entry);
      }
      const next = data.next_page_token;
      const noCursor = next === undefined || next === '';
      // The API documents the root response as one unpaginated list. A normal
      // folder must return an explicit boolean and a cursor only if it has more.
      if (noCursor && (data.has_more === false || parent === '' && data.has_more === undefined)) return files;
      if (parent === '' || data.has_more !== true || !isOpaque(next) || seenPages.has(next)) throw incomplete();
      seenPages.add(next);
      cursor = next;
    }
    throw incomplete();
  }

  async list(app, parent, signal) {
    folderToken(parent, true);
    return this.#list(await this.#authorize(app, signal), parent);
  }

  async files(app, parent, signal) { return this.list(app, parent ?? '', signal); }

  async #metadata(context, token, type, withUrl) {
    const data = await this.#request(context, 'POST', '/metas/batch_query', {
      json: { request_docs: [{ doc_token: token, doc_type: type }], with_url: withUrl },
    });
    if (data.failed_list !== undefined) {
      if (!Array.isArray(data.failed_list)) throw unconfirmed();
      if (data.failed_list.length) {
        const [failure] = data.failed_list;
        const noMetas = data.metas === undefined || Array.isArray(data.metas) && data.metas.length === 0;
        if (data.failed_list.length === 1 && failure?.token === token && noMetas) {
          if (failure.code === 970003) throw denied();
          if (failure.code === 970005) throw missing();
        }
        throw unconfirmed();
      }
    }
    const meta = Array.isArray(data.metas) && data.metas.length === 1 ? data.metas[0] : undefined;
    if (meta?.doc_token !== token || typeof meta.doc_type !== 'string' || meta.doc_type.toLowerCase() !== type ||
        typeof meta.title !== 'string') throw unconfirmed();
    const url = matchingLink(meta.url, token, type);
    if (withUrl && !url) throw unconfirmed();
    return { doc_token: token, doc_type: type, title: meta.title, ...(url ? { url } : {}) };
  }

  async metadata(app, token, type, signal) {
    if (!isId(token) || !metadataTypes.has(type)) throw invalid('无效的飞书资源类型或 ID');
    return this.#metadata(await this.#authorize(app, signal), token, type, true);
  }

  async #find(app, parent, title, isFile, signal) {
    parent = folderToken(parent ?? '', true);
    checkedName(title, Infinity);
    const context = await this.#authorize(app, signal);
    const candidates = (await this.#list(context, parent)).filter(file => isFile ? file.name === title && file.type === 'file' :
      file.name.replace(/\.(docx?|md)$/i, '') === title);
    if (!isFile && candidates.some(file => file.type === 'shortcut' && !file.shortcut_info)) throw incomplete();
    const matches = isFile ? candidates : candidates.filter(file => documentTypes.has(file.shortcut_info?.target_type ?? file.type));
    if (matches.length > 1) throw errorFor(409, 'FEISHU_DRIVE_NAME_AMBIGUOUS', '该目录存在多个同名资源，请核对后重试');
    const match = matches[0];
    if (!match) return undefined;
    const url = match.url ?? (await this.#metadata(context, match.shortcut_info?.target_token ?? match.token,
      match.shortcut_info?.target_type ?? match.type, true)).url;
    // QueuedSaveDocuments recognizes /docs/, not the deprecated /doc/ alias.
    if (!isFile && new URL(url).pathname.startsWith('/doc/')) throw unconfirmed();
    return url;
  }

  async find(app, parent, title, signal) { return this.#find(app, parent, title, false, signal); }
  async findFile(app, parent, title, signal) { return this.#find(app, parent, title, true, signal); }

  async createFolder(app, parent, name, signal) {
    const json = { folder_token: folderToken(parent, true), name: checkedName(name, 256).trim() };
    const context = await this.#authorize(app, signal);
    const data = await this.#request(context, 'POST', '/files/create_folder', { json });
    if (!isId(data.token)) throw unconfirmed();
    return data.token;
  }

  async rename(app, url, title, extension, signal) {
    const target = resourceLink(url);
    // The queue renames docx and uploaded files; folder uses the same verified
    // drive:file:upload scope. Legacy doc and unmapped resource kinds stay out.
    if (!renameTypes.has(target?.type) || extension !== undefined && (target.type !== 'file' || !['keep', 'allow'].includes(extension))) {
      throw invalid('不支持重命名此飞书资源或文件扩展名设置');
    }
    let name = checkedName(title, Infinity).trim();
    const context = await this.#authorize(app, signal);
    if (target.type === 'file' && extension !== 'allow') {
      let current;
      try { ({ title: current } = await this.#metadata(context, target.token, 'file', false)); }
      catch (error) { error.definitelyRejected = true; throw error; } // No PATCH was sent.
      if (!current.trim()) throw invalid('无法确认原文件扩展名，未重命名');
      const oldExt = fileExtension(current), newExt = fileExtension(name);
      if (oldExt && !newExt) name += oldExt;
      else if (oldExt && oldExt.toLowerCase() !== newExt.toLowerCase()) throw invalid('新名称不能更改原文件扩展名');
    }
    await this.#request(context, 'PATCH', `/files/${target.token}`, {
      query: { type: target.type }, json: { new_title: name }, emptyData: true,
    });
  }

  async trash(app, token, type, signal) {
    if (!isId(token) || !trashTypes.has(type)) throw invalid('无效的飞书资源类型或 ID');
    const data = await this.#request(await this.#authorize(app, signal), 'DELETE', `/files/${token}`, {
      query: { type, async: 'true' }, classifyError: rejectedTrashResponse,
    });
    if (isId(data.task_id)) return { taskId: data.task_id };
    if (type === 'folder' || data.task_id !== undefined) throw unconfirmed();
    // Code 0 confirms the request, not absence from a subsequent directory read.
    return {};
  }

  async trashStatus(app, taskId, signal) {
    if (!isId(taskId)) throw invalid('无效的飞书异步任务 ID');
    const data = await this.#request(await this.#authorize(app, signal), 'GET', '/files/task_check', {
      query: { task_id: taskId }, classifyError: rejectedTrashResponse,
    });
    if (!trashStatuses.has(data.status)) throw unconfirmed();
    return data.status;
  }

  async #multipartUpload(context, fields, file, initial) {
    const { signal } = context;
    let finish;
    try {
      const { upload_id, block_size, block_num } = await this.#request(context, 'POST', '/files/upload_prepare', { json: fields });
      if (!isOpaque(upload_id) || !Number.isSafeInteger(block_size) || block_size < 1 || block_size > singleUploadBytes ||
          !Number.isSafeInteger(block_num) || block_num !== Math.ceil(fields.size / block_size) || block_num > 1000) throw unconfirmed();
      for (let seq = 0; seq < block_num; seq++) {
        const offset = seq * block_size, size = Math.min(block_size, fields.size - offset);
        const blob = await fileBytes(file, offset, size, signal);
        await this.#request(context, 'POST', '/files/upload_part', {
          form: uploadForm({ upload_id, seq, size }, blob, fields.file_name), emptyData: true,
        });
      }
      await checkFile(file, initial);
      finish = { upload_id, block_num };
    } catch (error) {
      // Prepare and parts stage bytes only. Without a finish attempt this call
      // cannot publish a visible file, even if staging completed on the server.
      if (error?.code === 'FEISHU_DRIVE_UNCONFIRMED') {
        throw errorFor(503, 'FEISHU_DRIVE_UPLOAD_NOT_FINISHED', '未提交飞书分片上传的最终完成请求', true);
      }
      if (error instanceof ServiceError) throw error;
      throw localFileError();
    }
    return this.#request(context, 'POST', '/files/upload_finish', { json: finish });
  }

  async upload(app, parent, title, path, signal) {
    const parent_node = folderToken(parent, false);
    const file_name = checkedName(title, Infinity);
    if (typeof path !== 'string' || !isAbsolute(path)) throw localFileError();
    active(signal);
    let file, initial;
    try {
      try {
        file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
        initial = await file.stat({ bigint: true });
        if (!initial.isFile()) throw localFileError();
      } catch { throw localFileError(); }
      if (initial.size > BigInt(maxUploadBytes)) {
        throw errorFor(413, 'FEISHU_DRIVE_FILE_TOO_LARGE', '原始资料超过 100 MiB，未发起飞书上传', true);
      }
      const context = await this.#authorize(app, signal, this.uploadTimeout);
      const size = Number(initial.size), fields = { file_name, parent_type: 'explorer', parent_node, size };
      let data;
      if (size <= singleUploadBytes) {
        const blob = await fileBytes(file, 0, size, context.signal);
        await checkFile(file, initial);
        data = await this.#request(context, 'POST', '/files/upload_all', { form: uploadForm(fields, blob, file_name) });
      } else {
        data = await this.#multipartUpload(context, fields, file, initial);
      }
      if (!isId(data.file_token)) throw unconfirmed();
      // A failed read after a confirmed upload must not clear the queue's write
      // intent. A subsequent attempt reconciles by the exact staging filename.
      try { return (await this.#metadata(context, data.file_token, 'file', true)).url; }
      catch { throw unconfirmed(); }
    } finally {
      await file?.close().catch(() => {});
    }
  }
}
