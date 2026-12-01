export const DEFAULT_MATERIAL_DIRECTORY = '其他资料';
export const LEGACY_MATERIAL_DIRECTORY = '内部资料';

export const isDefaultMaterialDirectory = name => name === DEFAULT_MATERIAL_DIRECTORY || name === LEGACY_MATERIAL_DIRECTORY;
export const configuredMaterialDirectory = store => {
  const name = store.setting('internal-directory-name');
  return !name || isDefaultMaterialDirectory(name) ? DEFAULT_MATERIAL_DIRECTORY : name;
};
// The old built-in source and the old default directory are the same feature.
export const materialSourceNames = sources => [...new Set(sources.map(name =>
  name === '内部材料' || name === LEGACY_MATERIAL_DIRECTORY ? DEFAULT_MATERIAL_DIRECTORY : name))];

export const materialDirectoryNames = name => isDefaultMaterialDirectory(name)
  ? [name, name === DEFAULT_MATERIAL_DIRECTORY ? LEGACY_MATERIAL_DIRECTORY : DEFAULT_MATERIAL_DIRECTORY]
  : [name];
