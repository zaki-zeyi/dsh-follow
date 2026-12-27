import { isAbsolute } from 'node:path';
import { ServiceError } from './service-error.mjs';

// DSH 0.4 moved the directory to the workspace's default environment.
// Never trust a session's own cwd as the expected workspace directory.
export function workspacePath(registry, workspace) {
  const { defaultEnvironmentId, path } = workspace;
  const directory = defaultEnvironmentId === undefined
    ? path : registry.environments?.mainDirectory?.(defaultEnvironmentId);
  if (typeof directory !== 'string' || !isAbsolute(directory) || (path !== undefined && path !== directory)) {
    throw Object.assign(new ServiceError(503, '无法确认 DSH 工作区目录，请检查工作区环境后重试。'),
      { code: 'workspace/not-ready' });
  }
  return directory;
}
