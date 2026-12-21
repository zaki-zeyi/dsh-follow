import { lstatSync, readdirSync, realpathSync, unlinkSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';

const logName = /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/;

// DSH 0.2/0.3 can archive and detach, but has no permanent delete RPC.
// Never unlink a live log. Reopen the exact retired session under the backend's
// exclusive writer lease after disposal (often on the next DSH start).
async function eraseLog(persistence, header, eligible) {
  if (!persistence.open || !persistence.locate || !persistence.root) return false;
  const target = persistence.locate(header);
  if (target?.kind !== 'jsonl' || !logName.test(basename(target.path))) return false;
  const dir = dirname(target.path);
  if (basename(dir) !== header.id || dirname(dirname(dir)) !== resolve(persistence.root)) return false;
  const lease = await persistence.open(header.id, 'write');
  try {
    const stored = await persistence.stat(header.id);
    if (!eligible() || stored?.location?.path !== target.path ||
        stored.header.id !== header.id || stored.header.cwd !== header.cwd ||
        stored.header.agentPreset !== header.agentPreset || stored.header.origin ||
        stored.header.parentSession || stored.header.isSeeded) return false;
    // Refuse redirected project/session directories and non-regular files.
    if (realpathSync(dir) !== resolve(realpathSync(persistence.root), basename(dirname(dir)), header.id)) return false;
    const logs = readdirSync(dir).filter(name => logName.test(name)).map(name => resolve(dir, name));
    if (!logs.includes(target.path) || logs.some(path => !lstatSync(path).isFile())) return false;
    for (const path of logs) if (path !== target.path) unlinkSync(path);
    unlinkSync(target.path);
    return true;
  } finally { await lease.close(); }
}

export function imSessionRetirement({ host, nativeSessions, store, setting, definition, validateHeader }) {
  const key = setting + '-retired';
  const queue = () => store.setting(key) ?? [];
  let closed = false, pending = Promise.resolve();

  function replace(old, next) {
    store.transaction(() => {
      store.saveSetting(setting, next);
      store.saveSetting(key, [...queue(), { id: old.id, workspaceId: old.workspaceId }]);
    });
  }

  async function retire({ id, workspaceId }) {
    const registry = host.workspaceRegistry, persistence = host.sessionPersistence;
    const workspace = registry?.get(workspaceId);
    const eligible = () => !closed && definition.isSessionId(id) && workspace &&
      registry.get(workspaceId) === workspace && nativeSessions.workspaceState()?.id === workspaceId &&
      store.setting(setting)?.id !== id && !nativeSessions.ownsBoundSession?.(id);
    if (!eligible()) return;
    const snapshot = await persistence.stat(id);
    if (!eligible()) return;
    const agent = host.agents.get(id);
    if (snapshot || agent) {
      validateHeader(snapshot?.header ?? agent.session.header, id, workspace.path);
      if (agent?.status === 'running' || agent?.inbox?.nextTurn?.length || agent?.inbox?.nextStep?.length) return;
      if (!registry.archivedSessionIds?.includes(id)) {
        if (!workspace.sessionIds.includes(id)) return;
        await registry.archiveSession(id);
      }
      if (!eligible() || !registry.archivedSessionIds.includes(id)) return;
      if (workspace.sessionIds.includes(id)) await workspace.detachSession(id);
      const released = () => eligible() && registry.archivedSessionIds.includes(id) &&
        !workspace.sessionIds.includes(id) && !host.agents.get(id);
      if (!released() || !snapshot || !await eraseLog(persistence, snapshot.header, released)) return;
    }
    if (!eligible() || host.agents.get(id) || workspace.sessionIds.includes(id)) return;
    if (registry.archivedSessionIds?.includes(id)) await registry.unarchiveSession(id);
    if (!closed) store.saveSetting(key, queue().filter(item => item.id !== id));
  }

  function sweep(onlyId) {
    pending = pending.then(async () => {
      if (closed) return;
      for (const item of queue()) {
        if (onlyId && onlyId !== item.id) continue;
        try { await retire(item); }
        catch { store.runtimeLog?.('im.session.cleanup_deferred', { channel: definition.channel }, 'warn'); }
      }
    }).catch(() => {});
    return pending;
  }
  const off = host.on('session/disposed', session => {
    if (definition.isSessionId(session.id)) void sweep(session.id);
  });
  return { replace, sweep, async close() { closed = true; off(); await pending; } };
}
