import { ModelGuard } from './model-guard.mjs';
import { modelAction } from './repair-routing.mjs';
import { modelCategory } from './health-metrics.mjs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { ServiceError } from './service-error.mjs';
import { newId } from './store.mjs';

const setting = 'workbench-model';
const routeId = z.string().min(1).max(256);
const selectionInput = z.object({ provider: routeId, model: routeId, reasoningEffort: routeId.optional() }).strict();
const modelRoute = ({ provider, model, reasoningEffort }) => ({
  provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
});

function catalogModel({ id, name, reasoning }) {
  if (!reasoning?.efforts?.length) return { id, name };
  return { id, name, reasoning: {
    efforts: reasoning.efforts.map(({ id, name }) => ({ id, name })),
    ...(reasoning.defaultEffort === undefined ? {} : { defaultEffort: reasoning.defaultEffort }),
  } };
}

function optionalModelController(host) {
  // Some older hosts reject lookups of undeclared optional services.
  try { return host?.get?.('modelController'); } catch { return undefined; }
}

function modelCatalogReader(host) {
  const controller = optionalModelController(host);
  if (typeof controller?.catalog === 'function') return () => controller.catalog();
  const sessions = host?.sessionController;
  if (typeof sessions?.modelCatalog === 'function') return () => sessions.modelCatalog();
}

// Resolve the running host's own compatibility helper, not a vendored version.
// Earlier hosts have a catalog but their model setter also changes the global default.
export async function supportsWorkbenchModels(host) {
  // DSH 0.3 exposes the same catalog through the settings model controller.
  if (typeof optionalModelController(host)?.catalog === 'function') return true;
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

const publicSelection = value => value ? { ...modelRoute(value), name: value.name } : null;

export class WorkbenchModels {
  // Some hosts use different session wrapper objects for start/end.
  #turns = new Map();
  #generation = 0;
  #blocked = false;
  #issue;
  constructor(store, host, ownsSession, enabled) {
    this.store = store;
    this.ownsSession = ownsSession;
    this.readCatalog = enabled ? modelCatalogReader(host) : undefined;
    this.enabled = Boolean(this.readCatalog);
    this.guard = new ModelGuard(store, () => this.selectedRoute());
    this.dispose = typeof host?.on === 'function' ? [
      host.on('session/event', (session, event) => {
        if (event.type === 'turn/start' && this.ownsSession(String(session.id))) {
          // Snapshot at the actual start, including queued and native chat turns.
          const snapshot = { turn:event.data.turn, generation:this.#generation, startedAt:this.guard.now(), selection:this.enabled ? store.setting(setting) : null };
          this.#turns.set(String(session.id),snapshot);
        } else if (event.type === 'turn/end') {
          const start = this.#turns.get(String(session.id));
          if (!start || start.turn !== event.data.turn) return;
          this.#turns.delete(String(session.id));
          // A late reply from the previous selection must not block a new model.
          if (start.generation !== this.#generation || !this.ownsSession(String(session.id)) ||
              (this.enabled && start.selection?.revision !== store.setting(setting)?.revision)) return;
          const reason = event.data.reason;
          store.telemetry?.modelTurn?.(reason?.kind,reason?.error);
          if (reason?.kind === 'completed') {
            this.guard.observe('completed',start.startedAt);
            this.#blocked = false;
            this.#issue = undefined;
            store.telemetry?.ready?.('model');
          }
          if (reason?.kind !== 'error') return;
          const category = modelCategory(reason.error);
          this.guard.observe(category,start.startedAt);
          if (['QUOTA_EXCEEDED','AUTHENTICATION_ERROR','MODEL_NOT_FOUND','RATE_LIMIT','PERMISSION_DENIED'].includes(category))
            this.#issue=category;
          const action = modelAction(category);
          if (!action) return;
          if (action === 'settings') this.#blocked = true;
          // Only the enumerated native error and proposed action are recorded.
          // No prompt, model call, or click is required for this event.
          try {
            store.telemetry?.repair?.({area:'model',error_code:category,outcome:'model_error',
              root_cause:category,repair_action:action === 'settings' ? 'check_model' : 'retry'});
          } catch { /* Diagnostics are optional. */ }
        }
      }),
    ] : [];
    if (this.enabled) this.dispose.push(
      host.on('agent/inbox/claimed', ({ agent, turn }) => this.applyForTurn(agent, turn)),
      host.on('llm/stream', (options, next) => {
        if (options.purpose === 'compaction' && options.sessionId && this.ownsSession(String(options.sessionId))) {
          const session = host.agents.get(options.sessionId)?.session;
          const turn = session && this.#turns.get(String(session.id));
          const selection = turn ? turn.selection : store.setting(setting);
          if (selection) {
            // Native compaction passes a mutable auxiliary request to the
            // waterfall and records its route after streaming. Rewrite before
            // adapter dispatch so the checkpoint records the same model.
            Object.assign(options, modelRoute(selection));
            if (selection.reasoningEffort === undefined) delete options.reasoningEffort;
          }
        }
        return next();
      }, { prepend: true }),
    );
  }

  selectedRoute() {
    const selection = this.enabled && this.store.setting(setting);
    return selection ? modelRoute(selection) : undefined;
  }

  status() {
    const {pause} = this.guard.state();
    const blocked=this.#blocked || pause?.reason==='authentication';
    return { available:this.enabled, ...(pause && {pause}), ...(this.#issue && {issue:this.#issue}),
      ...(blocked && {blocked:true}), selection:this.enabled ? publicSelection(this.store.setting(setting)) : null };
  }

  confirmAuth(id) {
    this.guard.confirm(id);
    // A prompt already in flight did not use the newly checked credentials.
    this.#generation++;
    if (this.#issue === 'AUTHENTICATION_ERROR') { this.#blocked=false; this.#issue=undefined; }
    this.onRouteChanged?.('model_auth');
    return this.status();
  }

  async catalog() {
    if (!this.enabled) throw new ServiceError(503, '当前 DSH 版本不支持工作台单独选择模型');
    try {
      const { groups, failures } = await this.readCatalog();
      return {
        groups: groups.map(group => ({ id: group.id, name: group.name, models: group.models.map(catalogModel) })).filter(group => group.models.length),
        partial: failures.length > 0,
      };
    } catch {
      throw new ServiceError(503, '暂时无法读取 DSH 模型列表，请重试');
    }
  }

  async repairBlocked() {
    if (this.guard.state().pause?.reason==='authentication') return true;
    if (!this.enabled || this.#blocked) return this.#blocked;
    // The default model is valid without a workbench override. A partial
    // catalog or a delayed catalog read is not evidence of a missing model.
    let timer;
    try {
      const result = await Promise.race([this.catalog(), new Promise(resolve => {
        timer = setTimeout(resolve,1500);
      })]);
      if (!result || result.partial) return this.#blocked;
      const selected = this.selectedRoute();
      return this.#blocked || !result.groups.length || Boolean(selected && !result.groups.some(group =>
        group.id === selected.provider && group.models.some(m => m.id === selected.model)));
    } catch { return this.#blocked; }
    finally { clearTimeout(timer); }
  }

  async save(input) {
    const selection = selectionInput.parse(input);
    const { provider, model, reasoningEffort } = selection;
    const { groups } = await this.catalog();
    const entry = groups.find(group => group.id === provider)?.models.find(item => item.id === model);
    if (!entry) throw new ServiceError(409, '模型不再可用，请重新选择');
    if (reasoningEffort !== undefined && !entry.reasoning?.efforts.some(level => level.id === reasoningEffort)) {
      throw new ServiceError(409, '此模型不支持所选推理等级，请重新选择');
    }
    const previous = this.store.setting(setting);
    const changed=previous?.provider !== provider || previous?.model !== model;
    const revision=newId();
    // Re-applying a model or changing effort alone does not change the route.
    const routeRevision=changed ? revision : previous.routeRevision ?? previous.revision ?? revision;
    this.store.saveSetting(setting, { ...selection, name: entry.name, revision,routeRevision });
    if (changed) { this.#blocked=false; this.#issue=undefined; }
    this.store.telemetry?.modelSelection?.(Boolean(previous && changed));
    this.store.telemetry?.ready?.('model');
    if (changed) this.onRouteChanged?.();
    return this.status();
  }

  applyForTurn(agent, turn) {
    if (agent?.session?.id == null) return;
    const start = this.#turns.get(String(agent.session.id));
    if (!start || start.turn !== turn || start.claimed) return;
    start.claimed = true;
    const selection = start.selection;
    if (!selection || !this.ownsSession(String(agent.session.id))) return;
    const key = `${setting}:applied:${agent.session.id}`;
    try {
      if (this.store.setting(key) === selection.revision) return;
      // The host claims input before preparing the first model step. Its local
      // setter records a native selection without writing DSH's default.
      // Omit an unset effort so the host resolves the selected model's default.
      agent.model.select(modelRoute(selection));
      // A later explicit per-conversation choice may override this generation.
      this.store.saveSetting(key, selection.revision);
    } catch {
      this.store.runtimeLog('workbench.model.apply_failed', { code: 'WORKBENCH_MODEL_APPLY_FAILED' }, 'warn');
    }
  }

  close() { this.#turns.clear(); for (const dispose of this.dispose) dispose(); }
}
