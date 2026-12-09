import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { ServiceError } from './service-error.mjs';
import { newId } from './store.mjs';

const setting = 'workbench-model';
const selectionInput = z.object({ provider: z.string().min(1).max(256), model: z.string().min(1).max(256) }).strict();

// Resolve the running host's own compatibility helper, not a vendored version.
// Earlier hosts have a catalog but their model setter also changes the global default.
export async function supportsWorkbenchModels(host) {
  if (typeof host?.sessionController?.modelCatalog !== 'function') return false;
  try {
    const anchor = host.get('profileContext')?.installAnchor;
    const entry = createRequire(anchor).resolve('@deepseek-ai/dsh-app-boot');
    const { evaluatePluginCompatibility } = await import(pathToFileURL(entry).href);
    return !evaluatePluginCompatibility({ name: 'dsh-follow', version: '0.0.0', engines: { dsh: '>=0.2.2-rc.5' } });
  } catch {
    return false;
  }
}

const publicSelection = value => value ? { provider: value.provider, model: value.model, name: value.name } : null;

export class WorkbenchModels {
  #turns = new WeakMap();
  constructor(store, host, ownsSession, enabled) {
    this.store = store;
    this.host = host;
    this.ownsSession = ownsSession;
    this.enabled = enabled && typeof host.sessionController?.modelCatalog === 'function';
    this.dispose = this.enabled ? [
      host.on('session/event', (session, event) => {
        if (event.type === 'turn/start' && this.ownsSession(String(session.id))) {
          // Snapshot at the actual start, including queued and native chat turns.
          this.#turns.set(session, { turn: event.data.turn, selection: store.setting(setting) });
        }
      }),
      host.on('agent/inbox/claimed', ({ agent, turn }) => this.applyForTurn(agent, turn)),
    ] : [];
  }

  status() {
    return { available: this.enabled, selection: publicSelection(this.store.setting(setting)) };
  }

  async catalog() {
    if (!this.enabled) throw new ServiceError(503, '当前 DSH 版本不支持工作台单独选择模型');
    try {
      const { groups, failures } = await this.host.sessionController.modelCatalog();
      return {
        groups: groups.map(group => ({ id: group.id, name: group.name, models: group.models.map(({ id, name }) => ({ id, name })) })).filter(group => group.models.length),
        partial: failures.length > 0,
      };
    } catch {
      throw new ServiceError(503, '暂时无法读取 DSH 模型列表，请重试');
    }
  }

  async save(input) {
    const { provider, model } = selectionInput.parse(input);
    const { groups } = await this.catalog();
    const entry = groups.find(group => group.id === provider)?.models.find(item => item.id === model);
    if (!entry) throw new ServiceError(409, '模型不再可用，请重新选择');
    this.store.saveSetting(setting, { provider, model, name: entry.name, revision: newId() });
    return this.status();
  }

  applyForTurn(agent, turn) {
    const start = this.#turns.get(agent.session);
    if (start?.turn !== turn) return;
    this.#turns.delete(agent.session);
    const selection = start.selection;
    if (!selection) return;
    const key = `${setting}:applied:${agent.session.id}`;
    try {
      if (this.store.setting(key) === selection.revision) return;
      // The host claims input before preparing the first model step. Its local
      // setter records a native selection without writing DSH's default.
      agent.model.select({ provider: selection.provider, model: selection.model });
      // A later explicit per-conversation choice may override this generation.
      this.store.saveSetting(key, selection.revision);
    } catch {
      this.store.runtimeLog('workbench.model.apply_failed', { code: 'WORKBENCH_MODEL_APPLY_FAILED' }, 'warn');
    }
  }

  close() { for (const dispose of this.dispose) dispose(); }
}
