import assert from 'node:assert/strict';

// DSH 0.2.2-rc.5 parseInstallSpec accepts fewer characters than npm itself.
export function validateDshPackageName(name) {
  assert.ok(typeof name === 'string' && name.length <= 214 && /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/.test(name),
    'npm package name must be accepted by the DSH official installer');
  return name;
}

export function npmInstallationManifest(source) {
  const manifest = installationManifest(source);
  delete manifest.private;
  return { ...manifest, name: validateDshPackageName('@advance-lion/dsh-industry-research'),
    repository: { type: 'git', url: 'git+https://github.com/zaki-zeyi/dsh-industry-research.git' },
    homepage: 'https://github.com/zaki-zeyi/dsh-industry-research',
    publishConfig: { access: 'public', registry: 'https://registry.npmjs.org/' } };
}

export function installationManifest(source) {
  assert.ok(!Object.hasOwn(source, 'bundledDependencies') && !Object.hasOwn(source, 'bundleDependencies'),
    '源码清单不得声明内置依赖，否则直接 Git 安装会跳过依赖安装');
  for (const hook of ['preinstall', 'install', 'postinstall', 'prepare', 'prepack', 'postpack', 'prepublish', 'prepublishOnly', 'publish']) {
    assert.ok(!source.scripts?.[hook], `发布包不得带生命周期脚本：${hook}`);
  }
  return { ...source, bundledDependencies: Object.keys(source.dependencies) };
}
