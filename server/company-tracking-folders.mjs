import { driveToken, matchingDefaultFolders } from './folder-identity.mjs';
import { LibraryRefreshError } from './library-errors.mjs';

export const COMPANY_TRACKING_FOLDER = '公司追踪';
export const actualFolders = files => files.filter(file => file.type === 'folder' && !file.shortcut_info);

export function trackingParent(files) {
  const matches = matchingDefaultFolders(actualFolders(files), COMPANY_TRACKING_FOLDER);
  if (matches.length > 1) throw new LibraryRefreshError('FOLDER_AMBIGUOUS', '飞书根目录存在多个【公司追踪】目录，请先核对；本地记录保留', 409);
  return matches[0];
}

// Read only the actual configured root and its one known grouping directory.
// A new branch is never followed through a shortcut to another storage scope.
export async function companyTrackingChildren(list, rootToken, { nested = true } = {}) {
  const flat = await list(rootToken);
  const parent = nested ? trackingParent(flat) : undefined;
  return { flat, nested: parent ? actualFolders(await list(driveToken(parent))) : [], parent };
}
