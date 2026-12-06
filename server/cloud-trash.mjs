import { ServiceError } from './service-error.mjs';

// Drive forbids concurrent deletion calls. Share a queue across all card kinds.
export function serializeTrash(service,work){const job=(service.trashChain??Promise.resolve()).then(work);service.trashChain=job.catch(()=>{});return job;}
export const OPENAPI_TRASH_PROTOCOL = 'openapi-v1';

export function usesOpenApiTrash(service) {
  return service.binding?.transport === 'openapi' || service.openApiStorage != null;
}

// Call under serializeTrash. On OpenAPI, false means a known task is pending;
// true only permits independent, fresh verification of absence by the caller.
export async function trashTarget(service, app, target, persist, options) {
  // Never replay an OpenAPI attempt through the CLI after a transport change.
  if (usesOpenApiTrash(service) || target?.trashProtocol !== undefined) {
    return trashOpenApi(service.openApiStorage?.drive, app, target, persist, options);
  }
  return trashLegacy(service, app, target, persist);
}

const trashTypes = new Set(['doc', 'docx', 'file', 'folder']);
const isId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value);
const canAdmit = target => target.trashProtocol === OPENAPI_TRASH_PROTOCOL && target.trashState === 'ready' &&
  !target.done && target.taskId === undefined;
const sameTarget = (target, identity) => target.type === identity.type && target.token === identity.token &&
  target.parent === identity.parent;
const unverifiedTarget = () => new ServiceError(409, '无法确认当前飞书范围或原目录中的删除目标，请重新核对');
const unconfirmedTask = () => new ServiceError(503, '飞书删除任务结果未确认，请稍后继续核对');
const failedTask = () => new ServiceError(503, '飞书拒绝或未完成删除，请在飞书中核对目录');

function safeTrashError(error, fallback) {
  if (error?.code === 'FEISHU_DELETE_SCOPE_REQUIRED') {
    return Object.assign(new ServiceError(428, '当前应用尚未获得删除云文档的授权，请补充删除授权后重新核对'), {
      code: 'FEISHU_DELETE_SCOPE_REQUIRED',
    });
  }
  if (error?.status === 428 || error?.status === 401) {
    return new ServiceError(428, '请恢复原飞书应用和账号的授权后继续核对');
  }
  if (error?.status === 403) return new ServiceError(403, '当前飞书账号没有目标资源的操作权限');
  if (error?.status === 409) return unverifiedTarget();
  return fallback();
}

async function persistTrash(persist) {
  try {
    await persist();
  } catch {
    throw new ServiceError(503, '无法保存飞书删除进度，请稍后继续核对');
  }
}

// Keep the snapshot check synchronous at the request boundary. A caller may
// have changed active app/root while verification or persistence was yielding.
function checkCurrent(assertCurrent) {
  if (assertCurrent === undefined) return;
  try {
    const result = assertCurrent();
    if (result?.then) {
      Promise.resolve(result).catch(() => {});
      throw unverifiedTarget();
    }
    if (result === false) throw unverifiedTarget();
  } catch (error) {
    throw safeTrashError(error, unverifiedTarget);
  }
}

async function trashOpenApi(drive, app, target, persist, { verifyPresent, assertCurrent } = {}) {
  if (typeof drive?.trash !== 'function' || typeof drive?.trashStatus !== 'function') {
    throw new ServiceError(503, '飞书删除服务暂不可用，请稍后继续核对');
  }
  if (!target || typeof target !== 'object') throw unverifiedTarget();

  if (isId(target.taskId)) {
    if (target.trashProtocol === OPENAPI_TRASH_PROTOCOL && ['succeeded', 'failed'].includes(target.trashState)) {
      return true;
    }
    checkCurrent(assertCurrent);
    let status;
    try { status = await drive.trashStatus(app, target.taskId); }
    catch (error) { throw safeTrashError(error, unconfirmedTask); }
    checkCurrent(assertCurrent);
    if (status === 'process') return false;
    if (status !== 'success' && status !== 'fail') throw unconfirmedTask();
    target.trashProtocol = OPENAPI_TRASH_PROTOCOL;
    target.trashState = status === 'success' ? 'succeeded' : 'failed';
    await persistTrash(persist);
    if (status === 'fail') throw failedTask();
    return true;
  }

  // An old plan, malformed task reference or already-attempted write cannot be
  // upgraded to a new intent. Only consumers can reconcile an exact absence.
  if (!canAdmit(target)) return true;
  if (!trashTypes.has(target.type) || !isId(target.token) || !isId(target.parent) || target.parent === target.token ||
      typeof verifyPresent !== 'function') throw unverifiedTarget();
  const identity = Object.freeze({ type: target.type, token: target.token, parent: target.parent });
  let present;
  try { present = await verifyPresent(identity); }
  catch (error) { throw safeTrashError(error, unverifiedTarget); }
  if (present !== true || !canAdmit(target)) return true;
  if (!sameTarget(target, identity)) throw unverifiedTarget();

  // This durable marker deliberately also covers a crash before the network
  // call. No exception or missing task ID can reset it to an admissible state.
  target.trashState = 'attempted';
  await persistTrash(persist);
  checkCurrent(assertCurrent);
  if (!sameTarget(target, identity) || target.trashProtocol !== OPENAPI_TRASH_PROTOCOL ||
      target.trashState !== 'attempted' || target.done || target.taskId !== undefined) throw unverifiedTarget();
  let result;
  try { result = await drive.trash(app, identity.token, identity.type); }
  catch (error) {
    if (error?.definitelyRejected !== true) return true;
    target.trashState = 'failed';
    await persistTrash(persist);
    throw safeTrashError(error, failedTask);
  }
  if (!isId(result?.taskId)) {
    if (result && typeof result === 'object' && !Array.isArray(result) && Object.keys(result).length === 0) {
      target.trashState = 'succeeded';
      await persistTrash(persist);
    }
    return true;
  }
  target.taskId = result.taskId;
  target.trashState = 'polling';
  await persistTrash(persist);
  return false;
}

async function trashLegacy(service,app,target,persist){
  if(target.done)return true;
  const querying=Boolean(target.taskId);
  let response;
  try{response=await service.binding.json(querying
    ?['drive','+task_result','--scenario','task_check','--task-id',target.taskId,'--as','user','--json']
    :['drive','+delete','--file-token',target.token,'--type',target.type,'--yes','--as','user','--json'],app);
  }catch{throw new ServiceError(503,'飞书删除结果未确认，请检查当前应用的删除权限、登录和网络后重新核对');}
  if(response?.ok===false||response?.code&&Number(response.code)!==0)throw new ServiceError(503,'飞书未确认删除成功，请核对当前账号和删除权限');
  const result=response?.data??response;
  if(typeof result?.task_id==='string'&&result.task_id)target.taskId=result.task_id;
  persist();
  if(result?.failed||['failed','fail','failure'].includes(result?.status))throw new ServiceError(503,'飞书删除失败，请核对云端结果后重试');
  if(result?.deleted===true||querying&&result?.ready===true&&result?.status==='success')target.done=true;
  else if(!target.taskId)throw new ServiceError(503,'飞书尚未确认删除结果，请稍后继续核对');
  persist();return Boolean(target.done);
}
