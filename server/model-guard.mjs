import { createHash, randomUUID } from 'node:crypto';
import { ServiceError } from './service-error.mjs';
import { reportDelays } from './retry-policy.mjs';

// Join only on the local route. Effort changes, restarts and reselecting a
// rate-limited route cannot give each report a separate retry window.
export class ModelGuard {
  constructor(store, route, now = Date.now) {
    this.store = store;
    this.route = route;
    this.now = now;
  }
  key() {
    const route = this.route();
    const name = route ? [route.provider,route.model] : ['host-default'];
    return 'model-guard:' + createHash('sha256').update(JSON.stringify(name)).digest('hex');
  }
  state() {
    const key = this.key();
    const state = this.store.setting(key) ?? {};
    const pause = state.authId ? { reason:'authentication', id:state.authId } :
      state.until > this.now() ? { reason:'rate_limit', retryAt:state.until } : undefined;
    return { key, pause, single:Boolean(state.auth || state.level) };
  }
  assertReady() {
    const {pause} = this.state();
    if (!pause) return;
    const auth = pause.reason === 'authentication';
    throw Object.assign(new ServiceError(auth ? 409 : 429, auth
      ? '模型连续鉴权失败，已暂停新调研。请检查 DSH 密钥或登录状态，确认修复后恢复，或切换模型。'
      : '当前模型触发限流，已暂停新调研。请在等待结束后提交，或切换模型。'),
    { code:auth ? 'MODEL_AUTH_PAUSED' : 'MODEL_RATE_PAUSED', dispatchReason:'backoff' });
  }
  observe(category, startedAt) {
    const key = this.key(), now = this.now();
    const saved = this.store.setting(key);
    if (!saved?.auth && !saved?.level && !['AUTHENTICATION_ERROR','RATE_LIMIT'].includes(category)) return;
    const state = {...saved};
    if (category === 'AUTHENTICATION_ERROR') {
      state.auth = Math.min(2,(state.auth ?? 0)+1);
      if (state.auth === 2 && !state.authId) {
        state.authId = randomUUID();
        state.pausedAt = now;
        this.store.telemetry?.modelGuard?.('authentication');
      }
    } else if (category === 'RATE_LIMIT') {
      // Concurrent failures from the same wave count only once.
      if (!(state.until > now) && !(startedAt < state.until)) {
        state.level = Math.min(reportDelays.length,(state.level ?? 0)+1);
        const delay = reportDelays[state.level-1];
        state.until = now + delay;
        this.store.telemetry?.modelGuard?.('rate_limit', delay);
      }
      if (!state.authId) delete state.auth;
    } else {
      if (!state.authId || (category === 'completed' && startedAt >= state.pausedAt)) {
        delete state.auth;
        delete state.authId;
        delete state.pausedAt;
      }
      // A late, already in-flight success cannot reopen a throttled batch.
      if (category === 'completed' && startedAt >= state.until) {
        delete state.until;
        delete state.level;
      }
    }
    this.store.saveSetting(key,state);
    this.onChange?.();
  }
  confirm(id) {
    const key = this.key();
    const state = this.store.setting(key);
    if (!id || state?.authId !== id) throw new ServiceError(409,'模型状态已变化，请重新检查。');
    // Keep one real report in flight until the corrected credentials work.
    this.store.saveSetting(key,{...state,auth:1,authId:undefined,pausedAt:undefined});
    this.store.telemetry?.modelGuard?.('confirmed');
    this.onChange?.();
  }
}
