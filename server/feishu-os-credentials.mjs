import { createHash } from 'node:crypto';

const service = 'dsh-industry-research.feishu.v1';
const pending = new Map();
const storeError = () => Object.assign(new Error('系统凭据存储不可用'), { code: 'FEISHU_OS_CREDENTIALS_UNAVAILABLE' });

// The namespace is derived from one runtime's data directory. The runtime's
// exclusive directory lease must cover access for its lifetime. In addition,
// serialize overlapping provider instances in this process for a given entry.
// Never use this as a shared credential store for unrelated installations.
export function createFeishuOsCredentials(namespace, {
  platform = process.platform,
  load = () => import('@napi-rs/keyring'),
} = {}) {
  if (typeof namespace !== 'string' || !/^[a-f0-9]{64}$/.test(namespace)) throw storeError();
  let binding;
  async function entry(user) {
    binding ??= Promise.resolve().then(load);
    const { AsyncEntry } = await binding;
    // Native keyutils can silently lose credentials after reboot. For durable
    // credentials Linux must use Secret Service or report the store unavailable.
    return new AsyncEntry(service, user, platform === 'linux' ? { linux: { store: 'secret-service' } } : undefined);
  }

  return {
    async modify(key, change) {
      if (typeof key !== 'string' || !key || key.length > 350 || typeof change !== 'function') throw storeError();
      const user = createHash('sha256').update(namespace + '\0' + key).digest('hex');
      const turn = (pending.get(user) ?? Promise.resolve()).catch(() => {}).then(async () => {
        try {
          const credential = await entry(user);
          const plaintext = await credential.getPassword();
          const previous = plaintext === null ? undefined : JSON.parse(plaintext);
          if (plaintext !== null && (!previous || typeof previous !== 'object' || Array.isArray(previous))) throw storeError();
          const next = change(previous);
          if (next === undefined) return;
          if (next === null) {
            if (plaintext !== null) await credential.deleteCredential();
            return;
          }
          if (typeof next !== 'object' || Array.isArray(next) || typeof next.then === 'function') throw storeError();
          await credential.setPassword(JSON.stringify(next));
        } catch {
          // Some platform errors embed record data; do not retain causes or
          // print errors, and never fall back to plaintext or another account.
          throw storeError();
        }
      });
      pending.set(user, turn);
      try { await turn; }
      finally { if (pending.get(user) === turn) pending.delete(user); }
    },
  };
}
