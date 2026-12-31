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
      state.until > this.now() ? { reason:'rate_limit', retryAt:state.until } :
      state.networkUntil > this.now() ? { reason:'network',retryAt:state.networkUntil } : undefined;
    // After one transient error allow the next report to probe, without blocking submission.
    const probing=state.networkCount===1 && this.now()-state.networkAt<=15*60000;
    return { key, pause, single:Boolean(state.auth || state.level || state.networkUntil || probing) };
  }
  assertReady() {
    const {pause} = this.state();
    if (!pause) return;
    if (pause.reason==='network') throw Object.assign(new ServiceError(503,
      '当前模型连续出现网络错误或超时，已暂缓调研。请稍后重试或切换模型。'),
      {code:'MODEL_NETWORK_PAUSED',dispatchReason:'backoff'});
    const auth = pause.reason === 'authentication';
    throw Object.assign(new ServiceError(auth ? 409 : 429, auth
      ? '模型连续鉴权失败，已暂停新调研。请检查 DSH 密钥或登录状态，确认修复后恢复，或切换模型。'
      : '当前模型触发限流，已暂停新调研。请在等待结束后提交，或切换模型。'),
    { code:auth ? 'MODEL_AUTH_PAUSED' : 'MODEL_RATE_PAUSED', dispatchReason:'backoff' });
  }
  observe(category, startedAt) {
    const key = this.key(), now = this.now();
    const saved = this.store.setting(key);
    const transient=['NETWORK_ERROR','AI_TIMEOUT'].includes(category);
    if (!saved?.auth && !saved?.level && !saved?.networkCount && !transient &&
        !['AUTHENTICATION_ERROR','RATE_LIMIT'].includes(category)) return;
    const state = {...saved};
    // Ignore late results from the wave that caused the pause.
    if (!state.networkUntil || (now>=state.networkUntil && startedAt>=state.networkUntil)) {
      if (transient && !state.authId && !(state.until>now) && !(startedAt<state.until)) {
        const prior=state.networkUntil || now-state.networkAt<=15*60000 ? state.networkCount ?? 0 : 0;
        state.networkCount=Math.min(4,prior+1);
        state.networkAt=now;
        if (state.networkCount>=2) {
          const delay=reportDelays[state.networkCount-2];
          state.networkUntil=now+delay;
          this.store.telemetry?.modelGuard?.('network',delay,category,state.networkCount);
        }
      } else if (!transient && !(startedAt<state.networkAt)) {
        if (state.networkUntil) this.store.telemetry?.modelGuard?.(
          category==='completed'?'network_recovered':'network_changed',undefined,undefined,state.networkCount);
        delete state.networkUntil;
        delete state.networkCount;
        delete state.networkAt;
      }
    }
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
