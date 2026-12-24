import { defaultFolderName, folderVariants } from './default-folders.mjs';
export const DEFAULT_MATERIAL_DIRECTORY = '其他资料';
export const LEGACY_MATERIAL_DIRECTORY = '内部资料';

export const isDefaultMaterialDirectory = name => folderVariants(DEFAULT_MATERIAL_DIRECTORY).includes(name) || name === LEGACY_MATERIAL_DIRECTORY;
export const materialFolderName = (name, language) => isDefaultMaterialDirectory(name) && language === 'en'
  ? defaultFolderName(DEFAULT_MATERIAL_DIRECTORY, language) : name;
export const configuredMaterialDirectory = store => {
  const name = store.setting('internal-directory-name');
  return !name || isDefaultMaterialDirectory(name) ? DEFAULT_MATERIAL_DIRECTORY : name;
};
// The old built-in source and the old default directory are the same feature.
export const materialSourceNames = sources => [...new Set(sources.map(name =>
  name === '内部材料' || name === LEGACY_MATERIAL_DIRECTORY ? DEFAULT_MATERIAL_DIRECTORY : name))];

export const materialDirectoryNames = name => isDefaultMaterialDirectory(name)
  ? [name, ...[...folderVariants(DEFAULT_MATERIAL_DIRECTORY), LEGACY_MATERIAL_DIRECTORY].filter(label => label !== name)]
  : [name];
