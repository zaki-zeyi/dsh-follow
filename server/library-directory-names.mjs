import { folderVariants } from './default-folders.mjs';
import { driveToken, matchingFolders } from './folder-identity.mjs';
import { LibraryRefreshError } from './library-errors.mjs';

export const LIBRARY_DIRECTORY = '公司档案';
export const LIBRARY_DIRECTORY_NAMES = [...folderVariants(LIBRARY_DIRECTORY), '全量信息', '全量信息库'];

export function matchingLibraryFolders(files) {
  return new Map(LIBRARY_DIRECTORY_NAMES.flatMap(name => matchingFolders(files, name).map(file => [driveToken(file), file])));
}

export function ambiguousLibraryFolder() {
  return new LibraryRefreshError('LIBRARY_FOLDER_AMBIGUOUS', '飞书存储位置存在多个公司档案目录（含旧目录），请先核对唯一目录；本地记录保留', 409);
}

export function selectLibraryFolder(files, knownToken) {
  const matches = matchingLibraryFolders(files);
  if (knownToken) {
    if (matches.has(knownToken)) return matches.get(knownToken);
    throw new LibraryRefreshError('LIBRARY_CHANGED', '未找到已记录的公司档案目录，请在飞书核对原目录；本地记录保留', 409);
  }
  if (matches.size > 1) throw ambiguousLibraryFolder();
  return matches.values().next().value;
}
