import { setTimeout as wait } from 'node:timers/promises';

const steps = new Set(('lock listen database settings host_session service workspace feishu_chat wechat_chat ' +
  'model_catalog wechat_binding pin_sessions recovery schedules routes listener ready').split(' '));
const codes = new Set(('ENOENT EPERM EACCES EBUSY EAGAIN EADDRINUSE ENOSPC EMFILE EIO EEXIST ECONNRESET ECONNREFUSED ' +
  'ETIMEDOUT ERR_SQLITE_ERROR ERR_MODULE_NOT_FOUND MODULE_NOT_FOUND ERR_INVALID_ARG_TYPE ERR_REQUIRE_ESM ' +
  'ERR_DLOPEN_FAILED ABORT_ERR ENOTDIR EISDIR EROFS EINVAL SQLITE_BUSY SQLITE_LOCKED ERR_ACCESS_DENIED ERR_INVALID_ARG_VALUE ERR_REQUIRE_ASYNC_MODULE ERR_SERVER_ALREADY_LISTEN EADDRNOTAVAIL workspace/not-found').split(' '));

export function startupFields(details,error) {
  const code=[error?.code,error?.cause?.code].find(x=>codes.has(x));
  return {
    startup_step:steps.has(details.step) ? details.step : 'unknown',
    startup_error_kind:error ? (['TypeError','SyntaxError','TimeoutError','RangeError','ServiceError','AggregateError'].includes(error.name) ? error.name : 'other') : undefined,
    startup_code:code ?? (error ? 'unknown' : undefined),
    sqlite_code:code==='ERR_SQLITE_ERROR' && Number.isInteger(error?.errcode) && error.errcode>=0 && error.errcode<=65535 ? error.errcode : undefined,
    startup_retries:Number.isInteger(details.retries) && details.retries>=0 && details.retries<=10 ? details.retries : undefined,
  };
}

// Use only for idempotent initialization. Never replay task, login or notification dispatch.
export async function retryBusy(operation, startup) {
  for (let attempt=0;;attempt++) {
    try { return await operation(); }
    catch (error) {
      const busy = ['EBUSY','EAGAIN'].includes(error?.code) ||
        (error?.code==='ERR_SQLITE_ERROR' && [5,6].includes(error.errcode & 255));
      if (!busy || attempt>=2) throw error;
      startup.retries++;
      await wait(attempt ? 400 : 100);
    }
  }
}

export function exitContext(previous,env) {
  const known = value=>typeof value==='string' && value!=='unknown' && /^v?\d+\.\d+\.\d+/.test(value);
  const plugin_changed=known(previous.version) && known(env.plugin_version) ? previous.version!==env.plugin_version : undefined;
  const host_changed=known(previous.dshVersion) && known(env.dsh_version) ? previous.dshVersion!==env.dsh_version : undefined;
  const same_process=Number.isFinite(previous.processStart) && Number.isSafeInteger(previous.pid)
    ? previous.pid===process.pid && Math.abs(previous.processStart-(Date.now()-process.uptime()*1000))<2000 : undefined;
  const exit_context=previous.phase==='stopped' ? 'clean' : previous.phase==='closing' ? 'during_close' :
    previous.phase==='starting' ? 'during_start' : plugin_changed ? 'plugin_changed' :
    host_changed ? 'host_changed' : same_process===false ? 'new_process' : same_process ? 'same_process' : 'unknown';
  return {exit_context,plugin_changed,host_changed,same_process};
}
