import assert from 'node:assert/strict';
import { appendFileSync, existsSync, statSync } from 'node:fs';
import net from 'node:net';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const actor = { mode: 'custom', profile: 'research-offline-host', appId: 'cli_offlinehosttest', ownerOpenId: 'ou_offlinehosttest' };
export const appSecret = 'synthetic-offline-app-secret';
export const userToken = 'synthetic-offline-user-token';
export const refreshToken = 'synthetic-offline-refresh-token';
export const rootFolder = 'offlineRoot';
export const dailyFolder = 'offlineDaily';
export const company = '离线合成公司';
export const sourceId = 'offlineCompany';
export const sourceContent = '# 离线来源\n\n这是合成资料，不代表任何机构或人员。';
export const reportContent = '## 摘要\n\n离线宿主报告已读取合成来源。\n\n- [验收证据](https://offline.example.invalid/source)';
export const legacyMarkdown = '## 旧报告\n\n保留 *原文* 与 [链接](https://offline.example.invalid/legacy)。';
export const docURL = id => `https://offline-fixture.feishu.cn/docx/${id}`;

// Ordinary imports expose synthetic data only. The acceptance's real DSH child
// opts into instrumentation with this exact module URL and a new temp-home marker.
if (new URL(import.meta.url).search === '?install') {
  const home = process.env.DSH_HOME;
  const dir = home && dirname(home);
  assert.ok(dir && basename(dir).startsWith('dsh-native-openapi-host-') && home === join(dir, 'dsh') &&
    process.cwd() === dir && statSync(join(dir, '.offline-acceptance')).isFile(), 'Refusing to preload outside the disposable acceptance');
  const trace = (event, details = {}) => appendFileSync(join(dir, 'vendor.jsonl'), JSON.stringify({ pid: process.pid, event, ...details }) + '\n');
  const fail = () => { throw new Error('Offline DSH acceptance rejected an unexpected request'); };
  const loopback = host => host === '127.0.0.1' || host === '::1' || host === '[::1]';
  // Also fence outbound Node TCP that does not use fetch (https, axios, etc.).
  // The native keyring uses the private Unix D-Bus socket, not Node networking.
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const [options] = Array.isArray(args[0]) ? args[0] : net._normalizeArgs(args);
    if (options.path ? resolve(options.path).startsWith(dir + sep) : loopback(options.host)) return connect.apply(this, args);
    trace('blocked-socket');
    return fail();
  };
  const originalFetch = globalThis.fetch;
  const origin = 'https://open.feishu.cn';
  const api = '/open-apis';
  const docs = api + '/docs_ai/v1/documents';
  const drive = api + '/drive/v1/files';
  const library = 'offlineLibrary';
  const tenantToken = 'synthetic-offline-tenant-token';
  const folders = [
    { parent_token: '', name: '信息追踪平台', token: rootFolder, type: 'folder' },
    { parent_token: rootFolder, name: '全量信息库', token: library, type: 'folder' },
    { parent_token: rootFolder, name: '日报', token: dailyFolder, type: 'folder' },
  ];
  const documents = new Map([[sourceId, { parent: library, title: company, content: sourceContent }]]);
  const ok = data => Response.json({ code: 0, data });
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.protocol === 'http:' && loopback(url.hostname) && !url.username && !url.password) return originalFetch(input, init);
    // Nothing else is forwarded to the network, including unhandled Feishu paths.
    if (url.origin !== origin || url.username || url.password) {
      trace('blocked-fetch');
      return fail();
    }
    const request = new Request(input, init);
    const { method } = request, { pathname: path, searchParams } = url;
    try {
      request.signal.throwIfAborted();
      assert.equal(request.redirect, 'error');
      if (method === 'POST' && path === api + '/auth/v3/tenant_access_token/internal' && !url.search) {
        assert.deepEqual(await request.json(), { app_id: actor.appId, app_secret: appSecret });
        return Response.json({ code: 0, tenant_access_token: tenantToken });
      }
      if (method === 'GET' && path === api + '/bot/v3/info' && !url.search) {
        assert.equal(request.headers.get('authorization'), `Bearer ${tenantToken}`);
        return Response.json({ code: 0, bot: { open_id: 'ou_offlinefixturebot', activate_status: 2 } });
      }
      if (method === 'POST' && path === api + '/im/v1/messages' && url.search === '?receive_id_type=open_id') {
        assert.equal(request.headers.get('authorization'), `Bearer ${tenantToken}`);
        const body = await request.json();
        assert.equal(body.receive_id, actor.ownerOpenId);
        assert.equal(body.msg_type, 'text');
        assert.ok(JSON.parse(body.content).text.includes(docURL('offlineDailyReport')));
        return ok({ message_id: 'om_offlinefixture' });
      }
      assert.equal(request.headers.get('authorization'), `Bearer ${userToken}`);
      if (method === 'GET' && path === drive) {
        const parent = searchParams.get('folder_token');
        assert.ok(['', rootFolder, dailyFolder, library].includes(parent));
        trace('drive.list', { parent });
        const files = [...documents].filter(([, doc]) => doc.parent === parent).map(([id, doc]) => ({
          token: id, name: doc.title, type: 'docx', parent_token: parent, url: docURL(id),
        }));
        return ok({ files: [...folders.filter(folder => folder.parent_token === parent), ...files], has_more: false });
      }
      if (method === 'POST' && path === docs && !url.search) {
        const body = await request.json();
        const [, title] = /^<title>([^<]+)<\/title>\n/.exec(body.content) ?? [];
        const parent = body.parent_token ?? '';
        let id;
        if (parent === '' && title?.startsWith('行研保存草稿 ')) {
          assert.equal(body.format, 'xml');
          assert.equal(body.parent_position, 'my_library');
          id = 'offlineDraft';
        } else if (parent === dailyFolder) {
          assert.equal(body.format, 'markdown');
          assert.equal(body.content.split('\n').slice(1).join('\n'), reportContent);
          id = 'offlineDailyReport';
        } else if (parent === rootFolder && / · DSH-[a-f\d-]{36}$/.test(title)) {
          assert.equal(body.format, 'markdown');
          assert.equal(body.content.split('\n').slice(1).join('\n'), legacyMarkdown);
          id = 'offlineLegacyReport';
        } else return fail();
        assert.ok(!documents.has(id), 'Unexpected duplicate document creation');
        documents.set(id, { parent, title, content: body.content });
        trace('doc.create', { id });
        return ok({ document: { url: docURL(id) } });
      }
      const fetchPath = path.startsWith(docs + '/') && /^([A-Za-z]+)\/fetch$/.exec(path.slice(docs.length + 1));
      if (method === 'POST' && fetchPath && !url.search) {
        const id = fetchPath[1], doc = documents.get(id), { format } = await request.json();
        assert.ok(doc);
        assert.equal(format, id === 'offlineDraft' ? 'xml' : 'markdown');
        trace('doc.fetch', { id });
        if (id === 'offlineDailyReport') {
          // Let the parent prove that just creating a URL is not a publication.
          const deadline = Date.now() + 10_000;
          while (!existsSync(join(dir, 'release-readback'))) {
            assert.ok(Date.now() < deadline, 'Readback was never released');
            await delay(50, undefined, { signal: request.signal });
          }
        }
        trace('doc.readback', { id });
        return ok({ document: { document_id: id, title: doc.title, content: doc.content, revision_id: 1 } });
      }
      const renameId = path === `${drive}/offlineDailyReport` && method === 'PATCH' && url.search === '?type=docx';
      if (renameId) {
        const { new_title } = await request.json();
        assert.ok(new_title);
        documents.get('offlineDailyReport').title = new_title;
        trace('drive.rename', { id: 'offlineDailyReport' });
        return ok({});
      }
      return fail();
    } catch {
      trace('vendor-rejected', { method, path });
      return fail();
    }
  };
  trace('preload');
}
