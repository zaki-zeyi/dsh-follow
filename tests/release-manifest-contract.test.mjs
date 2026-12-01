import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installationManifest, npmInstallationManifest, validateDshPackageName } from '../scripts/plugin-manifest.mjs';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));

test('发布前拦截 npm 接受而 DSH 官方安装器拒绝的包名', () => {
  assert.equal(validateDshPackageName('@advance-lion/dsh-industry-research'), '@advance-lion/dsh-industry-research');
  assert.equal(validateDshPackageName('@team/research'), '@team/research');
  for (const name of ['@hhh!!/dsh-industry-research', 'UPPERCASE', 'name@1.0.0', 'x'.repeat(215)]) {
    assert.throws(() => validateDshPackageName(name), /DSH official installer/);
  }
});

test('npm 发布只改分发身份，不改变现有 Git 安装清单和运行依赖', () => {
  const npm = npmInstallationManifest(manifest);
  assert.equal(npm.name, '@advance-lion/dsh-industry-research');
  assert.equal(npm.private, undefined);
  assert.equal(npm.publishConfig.access, 'public');
  assert.deepEqual(npm.dependencies, manifest.dependencies);
  assert.deepEqual(npm.dsh, manifest.dsh);
  assert.equal(installationManifest(manifest).name, 'dsh-industry-research');
  assert.equal(installationManifest(manifest).private, true);
});
test('源码 Git 安装解析生产依赖，预构建清单将相同依赖全部内置', () => {
  const { bundledDependencies, ...rest } = installationManifest(manifest);
  assert.deepEqual(rest, manifest);
  assert.deepEqual([...bundledDependencies].sort(), Object.keys(manifest.dependencies).sort());
  assert.ok(manifest.dependencies.express);
  assert.throws(() => installationManifest({ ...manifest, bundledDependencies }), /跳过依赖安装/);
  assert.throws(() => installationManifest({ ...manifest, bundleDependencies: true }), /跳过依赖安装/);
  for (const hook of ['preinstall', 'install', 'postinstall', 'prepare', 'prepack', 'postpack', 'prepublish', 'prepublishOnly', 'publish']) {
    assert.ok(!manifest.scripts?.[hook], `unsafe lifecycle hook: ${hook}`);
  }
  for (const dependency of ['react', 'react-dom', '@xterm/xterm', 'vite']) {
    assert.ok(manifest.devDependencies[dependency], `${dependency} is already bundled in dist`);
    assert.equal(manifest.dependencies[dependency], undefined);
  }
  assert.ok(!manifest.files.includes('scripts'));
  for (const name of ['prepare-pty.mjs', 'terminal-turn-notify.mjs', 'repair-legacy-schedule-reference.mjs']) assert.ok(manifest.files.includes(`scripts/${name}`));
});
