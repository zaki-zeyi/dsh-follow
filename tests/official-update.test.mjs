import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { OfficialGitUpdates } from '../plugin/official-update.mjs';
import { PluginUpdates } from '../plugin/updates.mjs';
import { activeUpdate, claimUpdate, confirmUpdateRuntime } from '../plugin/update-operation.mjs';
import { repository, trustedGitSource } from '../plugin/update-release.mjs';

function fixture(t, options = {}) {
  const cacheDir = mkdtempSync(join(tmpdir(), 'official-update-'));
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }));
  const settings = new Map(), logs = [], calls = [];
  const service = { active: new Set(), store: { list: () => options.busy ? [{ status: 'running' }] : [],
    setting: key => settings.get(key), saveSetting: (key, value) => settings.set(key, value), runtimeLog: (...args) => logs.push(args) } };
  let installed = { name: 'dsh-industry-research', installed: true, version: '1.0.0', update: 'git', source: `${repository}#${'a'.repeat(40)}` };
  if (options.source) installed.source = options.source;
  if (options.unpinnedHost) delete installed.update;
  const manager = { listBundles: async () => [installed], updateBundle: async (...args) => {
    calls.push(args);
    if (options.wait) await options.wait;
    if (options.failure) return { result: { application: 'failed' }, restore: { application: 'applied' } };
    if (!options.mismatch) installed = { ...installed, version: '1.1.0', source: `${repository}#${'b'.repeat(40)}` };
    if (!options.unhealthy) {
      if (options.delayedHealth) setTimeout(() => confirmUpdateRuntime(cacheDir, '1.1.0'), 20);
      else confirmUpdateRuntime(cacheDir, '1.1.0');
    }
    return { result: { application: options.restart ? 'restart-required' : 'applied' } };
  } };
  const updater = new OfficialGitUpdates(service, () => manager, options.runtime ?? '1.0.0', {
    cacheDir, confirmationTimeout: 100, request: options.request, now: options.now,
  });
  updater.candidate = { version: '1.1.0', installCommit: 'b'.repeat(40) };
  return { cacheDir, service, manager, updater, calls, logs };
}

test('官方 Git 更新调用固定提交；卸载后结果由新实例读取且日志只导入一次', async t => {
  const f = fixture(t);
  f.updater.start('1.1.0'); f.updater.disposed = true; await f.updater.work;
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0][2].spec, `${repository}#${'b'.repeat(40)}`);
  const next = new OfficialGitUpdates(f.service, () => f.manager, '1.1.0', { cacheDir: f.cacheDir });
  assert.equal((await next.snapshot()).operation.state, 'updated');
  const count = f.logs.length; await next.snapshot(); assert.equal(f.logs.length, count);
  assert.equal(activeUpdate(f.cacheDir), undefined);
});

test('运行中的任务阻止官方更新，不调用宿主，不中断任务', async t => {
  const f = fixture(t, { busy: true }); f.updater.start('1.1.0'); await f.updater.work;
  assert.equal(f.calls.length, 0); assert.match(f.updater.record().error, /任务或写入/); assert.notEqual(f.service.updating, true);
});

test('宿主先返回安装成功，新实例稍后健康就绪时等待真实回执', async t => {
  const f = fixture(t, { delayedHealth: true });
  f.updater.start('1.1.0'); await f.updater.work;
  assert.equal(f.updater.record().state, 'updated');
});

test('本地安装与官方更新互斥，重复点击不会发起第二次安装', async t => {
  let done; const f = fixture(t, { wait: new Promise(resolve => { done = resolve; }) });
  const lease = claimUpdate(f.cacheDir, 'local');
  assert.throws(() => f.updater.start('1.1.0'), /另一个更新/); lease.release();
  f.updater.start('1.1.0'); assert.throws(() => f.updater.start('1.1.0'), /另一个更新/);
  const local = new PluginUpdates(f.service, f.manager, '1.0.0', { cacheDir: f.cacheDir });
  await assert.rejects(local.install(), /另一个更新/); done(); await f.updater.work;
  assert.equal(f.calls.length, 1);
});

test('同名 npm 包、其他 Git 仓库和本地来源不能进入官方 Git 更新', async t => {
  for (const source of ['^1.0.0', 'https://github.com/PerryLink/dsh-industry-research.git#' + 'a'.repeat(40), 'link:C:/plugin',
    'https://github.com/zaki-zeyi/dsh-industry-research-evil', `${repository}?url=evil`, `${repository}/other`]) {
    const f = fixture(t, { source });
    const status = await f.updater.snapshot();
    assert.equal(status.eligible, false);
    assert.match(status.unavailableReason, /插件 → 发现/);
    f.updater.start('1.1.0'); await f.updater.work; assert.equal(f.calls.length, 0);
  }
  assert.equal(trustedGitSource('git+ssh://git@github.com/zaki-zeyi/dsh-industry-research.git#' + 'a'.repeat(40)), true);
});

test('仅在宿主明确标记为可更新 Git 时接受本仓库来源，目标仍固定到正式提交', async t => {
  for (const source of ['github:zaki-zeyi/dsh-industry-research', repository, `${repository}#main`,
    `${repository}#release`, `${repository}#v1.0.0`, 'git@github.com:zaki-zeyi/dsh-industry-research.git']) {
    const f = fixture(t, { source });
    assert.equal((await f.updater.snapshot()).eligible, true, source);
    f.updater.start('1.1.0'); await f.updater.work;
    assert.equal(f.updater.record().state, 'updated');
    assert.equal(f.calls[0][2].spec, `${repository}#${'b'.repeat(40)}`);
  }
});

test('真实 DSH 不给裸地址和标签设置 update 标记，提示先固定来源且不尝试卸载', async t => {
  for (const source of ['github:zaki-zeyi/dsh-industry-research', `${repository}#main`, `${repository}#plugin-install-v1.0.0`]) {
    const f = fixture(t, { source, unpinnedHost: true });
    const status = await f.updater.snapshot();
    assert.equal(status.eligible, false);
    assert.match(status.unavailableReason, /DSH 要求固定提交/);
    f.updater.start('1.1.0'); await f.updater.work;
    assert.equal(f.calls.length, 0);
  }
});

test('不支持 Git 更新的宿主提示先升级 DSH', async t => {
  const f = fixture(t);
  delete f.manager.updateBundle;
  const status = await f.updater.snapshot();
  assert.equal(status.eligible, false);
  assert.match(status.unavailableReason, /请先升级 DSH/);
});

test('拒绝运行版本降级，允许把宿主基础包同步到已运行的槽位版本', async t => {
  const newer = fixture(t, { runtime: '1.2.0' }); assert.equal((await newer.updater.snapshot()).candidateVersion, null);
  newer.updater.start('1.1.0'); await newer.updater.work; assert.equal(newer.calls.length, 0);
  const same = fixture(t, { runtime: '1.1.0' }); assert.equal((await same.updater.snapshot()).candidateVersion, '1.1.0');
  same.updater.start('1.1.0'); await same.updater.work; assert.equal(same.updater.record().state, 'updated');
});

test('重启要求、版本不符、健康未确认、宿主恢复分别报告真实结果', async t => {
  for (const [options, state] of [[{ restart: true }, 'restart-required'], [{ mismatch: true }, 'failed'], [{ unhealthy: true }, 'failed'], [{ failure: true }, 'restored']]) {
    const f = fixture(t, options); f.updater.start('1.1.0'); await f.updater.work;
    assert.equal(f.updater.record().state, state); assert.equal(f.service.updating, false);
  }
});

test('断网检查保留原版本；未完成的持久化操作在重新启动后显示中断', async t => {
  const f = fixture(t); f.updater.request = async () => { throw new Error('network offline'); };
  const status = await f.updater.check(); assert.match(status.error, /offline/); assert.equal(status.candidateVersion, null); assert.equal(f.calls.length, 0);
  writeFileSync(f.updater.file, JSON.stringify({ id: 'crash', state: 'removing', version: '1.1.0' }));
  assert.equal((await f.updater.snapshot()).operation.state, 'interrupted');
});

test('无法持久化安装意图时释放互斥状态且不调用宿主', t => {
  const f = fixture(t); f.updater.file = f.cacheDir;
  assert.throws(() => f.updater.start('1.1.0'));
  assert.equal(activeUpdate(f.cacheDir), undefined); assert.equal(f.calls.length, 0);
});

function dailyRelease() {
  const manifest = { schema: 'dsh-industry-research/update/v1', name: 'dsh-industry-research', version: '1.1.0',
    sourceCommit: 'c'.repeat(40), installCommit: 'b'.repeat(40), installTag: 'plugin-install-v1.1.0',
    archiveSha256: 'd'.repeat(64), archiveName: 'dsh-industry-research-1.1.0.tgz', archiveSize: 42 };
  const bytes = JSON.stringify(manifest), base = repository.replace(/\.git$/, '') + '/releases/download/v1.1.0/';
  return {
    bytes,
    release: { tag_name: 'v1.1.0', target_commitish: manifest.sourceCommit, immutable: true, draft: false, prerelease: false,
      published_at: '2026-01-01T00:00:00Z', assets: [
        { name: 'update-manifest.json', browser_download_url: base + 'update-manifest.json', digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}` },
        { name: manifest.archiveName, browser_download_url: base + manifest.archiveName, digest: `sha256:${manifest.archiveSha256}`, size: manifest.archiveSize },
      ] },
  };
}

test('每日只检查一次正式版；黄点可见但不会自动调用宿主安装', async t => {
  let now = 0;
  const { release, bytes } = dailyRelease(), requests = [];
  const f = fixture(t, { now: () => now, request: async url => {
    requests.push(url);
    return new Response(url.endsWith('/releases/latest') ? JSON.stringify(release) : bytes);
  } });
  f.updater.candidate = null;
  await f.updater.checkDaily();
  assert.equal(f.updater.updateAvailable, true);
  assert.equal((await f.updater.snapshot()).candidateVersion, '1.1.0');
  assert.equal(requests.length, 2);
  assert.match(requests[0], /\/releases\/latest$/);
  now = 86_399_999;
  await f.updater.checkDaily();
  assert.equal(requests.length, 2);
  now++;
  release.prerelease = true;
  await f.updater.checkDaily();
  assert.equal(requests.length, 3, '预发布版不会下载更新清单');
  assert.equal(f.updater.updateAvailable, false);
  assert.equal(f.calls.length, 0);
});

test('每日检查跳过不支持更新的安装来源、切换期和已关闭服务', async t => {
  let requests = 0;
  const request = async () => { requests++; throw new Error('unexpected network request'); };
  const unsupported = fixture(t, { unpinnedHost: true, request });
  await unsupported.updater.checkDaily();
  assert.equal(unsupported.updater.updateAvailable, false);
  const f = fixture(t, { request });
  f.service.activationPending = true;
  await f.updater.checkDaily();
  f.service.activationPending = false;
  const lease = claimUpdate(f.cacheDir, 'official');
  try { await f.updater.checkDaily(); }
  finally { lease.release(); }
  f.updater.startDailyChecks(); f.updater.close();
  await f.updater.checkDaily();
  assert.equal(requests, 0);
});

test('宿主退出后遗留的更新租约可由下一进程恢复', t => {
  const f = fixture(t);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { claimUpdate } from ${JSON.stringify(new URL('../plugin/update-operation.mjs', import.meta.url).href)}; claimUpdate(process.argv[1], 'official');`, f.cacheDir],
  { encoding: 'utf8', windowsHide: true });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(activeUpdate(f.cacheDir), undefined);
  const lease = claimUpdate(f.cacheDir, 'local'); lease.release();
  writeFileSync(join(f.cacheDir, 'official-update.json'), '{');
  assert.doesNotThrow(() => confirmUpdateRuntime(f.cacheDir, '1.1.0'), 'Damaged optional update metadata does not stop the workbench');
});

test('独立加载的新实例通过磁盘租约互斥并提交健康回执', async t => {
  const isolated = await import('../plugin/update-operation.mjs?isolated-hmr');
  let done; const f = fixture(t, { wait: new Promise(resolve => { done = resolve; }), unhealthy: true });
  f.updater.start('1.1.0');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(isolated.activeUpdate(f.cacheDir).id, f.updater.record().id);
  assert.throws(() => isolated.claimUpdate(f.cacheDir, 'local'), /另一个更新/);
  const next = new OfficialGitUpdates(f.service, () => f.manager, '1.1.0', { cacheDir: f.cacheDir });
  assert.equal((await next.snapshot()).busy, true);
  isolated.confirmUpdateRuntime(f.cacheDir, '1.1.0');
  done(); await f.updater.work;
  assert.equal(f.updater.record().state, 'updated');
  assert.equal(isolated.activeUpdate(f.cacheDir), undefined);
});

test('旧版误报仅在当前启动的健康回执与目标版本一致时校正', async t => {
  const f = fixture(t);
  f.updater.start('1.1.0'); await f.updater.work;
  const record = f.updater.record();
  const next = new OfficialGitUpdates(f.service, () => f.manager, '1.1.0', { cacheDir: f.cacheDir });
  writeFileSync(f.updater.file, JSON.stringify({ ...record, installCommit: undefined, state: 'removing' }));
  const settling = await next.snapshot();
  assert.equal(settling.operation.state, 'removing'); assert.equal(settling.busy, true);
  writeFileSync(f.updater.file, JSON.stringify({ ...record, state: 'failed', error: 'DSH 已完成安装，但工作台新版健康状态尚未确认' }));
  assert.equal((await next.snapshot()).operation.state, 'updated');
  writeFileSync(f.updater.file, JSON.stringify({ ...record, id: 'different-operation', state: 'failed', error: 'DSH 已完成安装，但工作台新版健康状态尚未确认' }));
  assert.equal((await next.snapshot()).operation.state, 'failed');
  writeFileSync(f.updater.file, JSON.stringify({ ...record, state: 'failed', error: 'download failed' }));
  assert.equal((await next.snapshot()).operation.state, 'failed');
  rmSync(join(f.cacheDir, 'official-ready.json'));
  confirmUpdateRuntime(f.cacheDir, '1.1.0');
  assert.equal((await next.snapshot()).operation.state, 'failed');
  writeFileSync(f.updater.file, JSON.stringify({ ...record, state: 'failed', error: 'DSH 已完成安装，但工作台新版健康状态尚未确认' }));
  assert.equal((await next.snapshot()).operation.state, 'failed', 'No receipt yet');
  confirmUpdateRuntime(f.cacheDir, '1.1.0');
  assert.equal((await next.snapshot()).operation.state, 'updated', 'Legacy result preceded activation; the actual healthy boot can confirm it');
});
