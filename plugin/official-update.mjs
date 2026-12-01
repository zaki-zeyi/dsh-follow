import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { activeUpdate, claimUpdate, confirmedUpdateRuntime } from './update-operation.mjs';
import { pauseForUpdate } from './update-busy.mjs';
import { newerVersion, packageName, npmPackageName, readVerifiedRelease, repository, trustedGitSource } from './update-release.mjs';

const terminal = new Set(['updated', 'failed', 'restored', 'restart-required', 'interrupted']);

export class OfficialGitUpdates {
  constructor(service, manager, version, { cacheDir, request = fetch, confirmationTimeout = 15_000, installedName = packageName } = {}) {
    this.service = service; this.manager = manager; this.version = version;
    this.cacheDir = cacheDir; this.request = request;
    this.installedName = installedName;
    this.confirmationTimeout = confirmationTimeout;
    this.file = resolve(cacheDir, 'official-update.json');
    this.candidate = null; this.error = ''; this.checkedAt = null;
  }

  record() {
    const live = activeUpdate(this.cacheDir);
    if (live?.kind === 'official' && live.record) return live.record;
    try {
      const record = JSON.parse(readFileSync(this.file, 'utf8'));
      if (live?.kind === 'official' && live.id === record.id) return record;
      // A legacy updater has no disk lease. Give its final result a bounded
      // grace period after this boot confirms health, instead of flashing an interruption.
      if (!record.installCommit && !terminal.has(record.state) && confirmedUpdateRuntime(this.cacheDir, record, 30_000)) return record;
      if (!terminal.has(record.state)) return { ...record, state: 'interrupted', error: '上次更新被中断，请检查当前版本后重试' };
      return record;
    } catch { return null; }
  }

  save(operation, state, extra = {}) {
    const at = new Date().toISOString();
    operation.record = { ...operation.record, ...extra, state, updatedAt: at,
      events: [...(operation.record?.events ?? []), { at, state, ...extra }].slice(-50) };
    mkdirSync(this.cacheDir, { recursive: true });
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    writeFileSync(temporary, JSON.stringify(operation.record, null, 2));
    renameSync(temporary, this.file);
  }

  async installed() { return (await this.manager()?.listBundles?.() ?? []).find(item => item.name === this.installedName); }

  channel(installed) {
    if (!installed?.installed) return null;
    if (installed.name === packageName && installed.update === 'git' && trustedGitSource(installed.source)) return 'git';
    if (installed.name === npmPackageName && installed.update === 'registry') return 'registry';
    return null;
  }

  async snapshot() {
    const installed = await this.installed();
    const supported = typeof this.manager()?.updateBundle === 'function';
    const channel = this.channel(installed);
    const eligible = supported && Boolean(channel) && (channel !== 'registry' || typeof this.manager()?.listVersions === 'function');
    const candidate = this.candidate && newerVersion(this.candidate.version, installed?.version) &&
      !newerVersion(this.version, this.candidate.version) ? this.candidate : null;
    let operation = this.record();
    // Recover only the legacy acknowledgement failure, with a receipt emitted
    // by this boot after the new runtime passed health and activation checks.
    if (operation?.state === 'failed' && operation.error === 'DSH 已完成安装，但工作台新版健康状态尚未确认' &&
      operation.version === this.version && installed?.version === this.version && eligible &&
      confirmedUpdateRuntime(this.cacheDir, operation)) {
      const reconciled = { record: operation };
      this.save(reconciled, 'updated', { installedVersion: installed.version, error: '', confirmation: 'runtime-health-receipt' });
      operation = reconciled.record;
    }
    // Transfer the durable audit into the platform log after a full plugin replacement.
    if (operation && terminal.has(operation.state)) {
      try {
        const cursor = `${operation.id}:${operation.updatedAt}`;
        if (this.service.store.setting('official-update-log-cursor') !== cursor) {
          for (const event of operation.events ?? []) this.service.store.runtimeLog?.(`update.official.${event.state}`,
            { operationId: operation.id, from: operation.from, version: operation.version, ...event }, event.error ? 'error' : 'info');
          this.service.store.saveSetting('official-update-log-cursor', cursor);
        }
      } catch { /* The old runtime's store can already be closed during HMR. */ }
    }
    return { packageName: this.installedName, channel, installedVersion: installed?.version ?? null, runningVersion: this.version, source: installed?.source ?? null,
      supported, eligible, candidateVersion: candidate?.version ?? null, checkedAt: this.checkedAt,
      checking: Boolean(this.checking), error: this.error, operation,
      busy: Boolean(activeUpdate(this.cacheDir) || operation && !terminal.has(operation.state)),
      unavailableReason: !supported ? '当前 DSH 不支持官方插件更新，请先升级 DSH' :
        !eligible ? '当前安装来源不支持原地更新，请从 DSH「插件 → 发现」安装正式 npm 包或固定 Git 提交的版本' : null };
  }

  async check() {
    if (!this.checking) this.checking = (async () => {
      this.error = '';
      try {
        const installed = await this.installed();
        const channel = this.channel(installed);
        if (channel === 'registry') {
          const listing = await this.manager().listVersions(this.installedName);
          if (listing.status !== 'listed') throw new Error(listing.reason || 'npm 版本检查失败，请重试');
          const candidate = listing.versions.find(item => item.tags?.includes('latest') && item.bundle &&
            !item.prerelease && !item.deprecated && !item.incompatible && newerVersion(item.version, installed.version));
          this.candidate = candidate ? { version: candidate.version, channel, registry: listing.registry } : null;
        } else {
          this.candidate = await readVerifiedRelease(this.request, installed?.version);
        }
        this.checkedAt = new Date().toISOString();
      } catch (error) { this.error = error.message; this.candidate = null; }
      finally { this.checking = null; }
    })();
    await this.checking;
    return this.snapshot();
  }

  start(version) {
    const target = this.candidate;
    if (!target || target.version !== version) throw new Error('版本信息已变化，请重新检查更新');
    const lease = claimUpdate(this.cacheDir, 'official');
    const operation = lease.operation;
    operation.record = { id: operation.id, packageName: this.installedName, channel: target.channel ?? 'git', version: target.version,
      installCommit: target.installCommit, startedAt: operation.startedAt, events: [] };
    try { this.save(operation, 'checking'); }
    catch (error) { lease.release(); throw error; }
    // DSH owns updateBundle: do not await it from a disposer or a request whose
    // route will disappear when DSH unloads this package.
    this.work = this.run(target, operation).finally(() => lease.release());
    void this.work.catch(() => {});
    return operation.record;
  }

  async run(target, operation) {
    let resume;
    try {
      const manager = this.manager(), installed = await this.installed();
      const channel = this.channel(installed);
      if (typeof manager?.updateBundle !== 'function' || !channel || channel !== (target.channel ?? 'git')) {
        throw new Error('当前安装来源不支持此更新，请重新检查安装来源和版本');
      }
      if (!newerVersion(target.version, installed.version) || newerVersion(this.version, target.version)) throw new Error('目标版本不能低于当前运行版本，且必须高于宿主安装版本');
      resume = pauseForUpdate(this.service);
      this.save(operation, 'installing', { from: installed.version });
      const result = await manager.updateBundle(this.installedName, target.version, {
        ...(channel === 'git' ? { spec: `${repository}#${target.installCommit}` } : { registry: target.registry }), requestId: operation.record.id,
      });
      const application = result?.result?.application;
      const current = (await manager.listBundles()).find(item => item.name === this.installedName);
      const matches = current?.installed && current.version === target.version && this.channel(current) === channel &&
        (channel === 'registry' || current.source.endsWith(`#${target.installCommit}`));
      if (application === 'restart-required' && matches) {
        this.save(operation, 'restart-required', { error: 'DSH 已安装新版，当前宿主需要重启后生效' });
      } else if (application === 'applied' && matches) {
        const deadline = Date.now() + this.confirmationTimeout;
        while (!confirmedUpdateRuntime(this.cacheDir, operation.record) && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        if (!confirmedUpdateRuntime(this.cacheDir, operation.record)) throw new Error('新版运行健康确认超时，请检查工作台状态后重试');
        this.save(operation, 'updated', { installedVersion: current.version, error: '' });
      } else {
        const restored = result?.restore?.application === 'applied' && current?.version === installed.version;
        this.save(operation, restored ? 'restored' : 'failed', {
          error: result?.result?.error?.diagnostic ?? (restored ? '更新失败，DSH 已恢复原版本' : 'DSH 未完成更新，请查看宿主安装日志后重试'),
          application: application ?? 'unknown', restoredVersion: restored ? current.version : null,
        });
      }
    } catch (error) { this.save(operation, 'failed', { error: error.message }); }
    finally { if (resume && !this.disposed) { try { resume(); } catch {} } }
  }

  progress(progress) {
    const operation = activeUpdate(this.cacheDir);
    if (operation?.kind === 'official' && progress.requestId === operation.record?.id && !terminal.has(operation.record.state)) {
      this.save(operation, progress.step);
    }
  }
}
