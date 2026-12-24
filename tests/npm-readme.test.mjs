import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gallery } from '../scripts/sync-market-screenshots.mjs';
import { npmReadme, packageReadme } from '../scripts/npm-readme.mjs';

const commit = 'a'.repeat(40);
function snapshot(t, body) {
  const dir = mkdtempSync(join(tmpdir(),'npm-readme-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  mkdirSync(join(dir,'docs'));
  writeFileSync(join(dir,'README.md'),'offline install instructions');
  writeFileSync(join(dir,'docs/github-readme.md'),body);
  return dir;
}

test('npm uses the archived GitHub README and pins relative destinations to that commit', t => {
  const dir = snapshot(t, [
    '## 最新版本 · v0.13.168',
    '[用法](docs/help.md#安装) [线上](https://example.org/) [页内](#使用)',
    '| <img width="200" src="docs/support.jpg" alt="联系"> | ![图](./docs/other.png) |',
    '<img alt="示意" src="https://example.org/screenshot.jpg" />',
    '<details>', '<summary>历史</summary>', '旧版说明', '</details>',
    '```md', '[原样](docs/demo.md)', '```',
  ].join('\r\n'));
  const text = npmReadme(dir, '0.13.168', commit, 'dsh-follow');
  assert.ok(text.includes('[用法](https://github.com/zaki-zeyi/dsh-follow/blob/'+commit+'/docs/help.md#安装)'));
  assert.ok(text.includes('[线上](https://example.org/) [页内](#使用)'));
  assert.ok(text.includes('![示意](https://example.org/screenshot.jpg)'));
  for (const name of ['support.jpg','other.png'])
    assert.ok(text.includes('https://raw.githubusercontent.com/zaki-zeyi/dsh-follow/'+commit+'/docs/'+name));
  assert.match(text,/\*\*历史\*\*\n旧版说明/);
  assert.ok(text.includes('[原样](docs/demo.md)'));
  assert.doesNotMatch(text,/offline install|<img|<details>/);
  assert.throws(()=>npmReadme(dir, '0.13.169', commit, 'dsh-follow'),/version/);
});

test('only old archives can use the historical npm template', t => {
  const dir = snapshot(t, '');
  rmSync(join(dir,'docs/github-readme.md'));
  assert.throws(()=>npmReadme(dir,'0.13.168',commit,'dsh-follow'),/ENOENT/);
  const old = npmReadme(dir,'0.13.167',commit,'dsh-follow');
  assert.match(old,/dsh-follow@具体版本号/);
  assert.doesNotMatch(old,/\{\{PACKAGE_NAME\}\}/);
});

test('npm omits the history section through its subsections but keeps subsequent sections', t => {
  const dir = snapshot(t, [
    '## 最新版本 · v0.13.171', '[完整说明](docs/release-0.13.171.md)',
    '## 历史版本说明', '保留相似标题', '```md', '## 历史版本', '```',
    '## 历史版本', '<details>', '<summary>查看历史版本更新</summary>',
    '### v0.13.170', '旧更新', '~~~md', '## 示例标题', '~~~', '</details>',
    '## 联系我们', '[帮助](docs/help.md)', '',
  ].join('\r\n'));
  assert.equal(npmReadme(dir, '0.13.171', commit, 'dsh-follow'), [
    '## 最新版本 · v0.13.171', '[完整说明](https://github.com/zaki-zeyi/dsh-follow/blob/'+commit+'/docs/release-0.13.171.md)',
    '## 历史版本说明', '保留相似标题', '```md', '## 历史版本', '```',
    '## 联系我们', '[帮助](https://github.com/zaki-zeyi/dsh-follow/blob/'+commit+'/docs/help.md)', '',
  ].join('\n'));
});

test('npm strips trailing history only for new releases, keeping older repacks reproducible', t => {
  const history = '## 历史版本\n\n### 旧版本\n旧版说明\n';
  for (const version of ['0.13.170', '0.13.171']) {
    const intro = '## 最新版本 · v' + version + '\n\n本版说明\n\n';
    const dir = snapshot(t, intro + history);
    const text = npmReadme(dir, version, commit, 'dsh-follow');
    assert.equal(text, version === '0.13.170' ? intro + history : intro.trimEnd() + '\n');
  }
});

test('market gallery follows the framed product images in README order', () => {
  const readme = readFileSync('README.md', 'utf8');
  const entries = gallery(readme);
  const paths = JSON.parse(readFileSync('screenshots.json', 'utf8'));
  assert.deepEqual(paths, entries.map(entry => entry.path), '请运行 npm run market:sync');
  assert.equal(entries.flatMap(entry => entry.images).length, (readme.split('## 历史版本')[0].match(/<img [^>]*src="(?!docs\/)/g) ?? []).length);
  for (const path of paths) assert.equal(readFileSync(path).toString('ascii', 1, 4), 'PNG');
});

test('npm keeps the entire current README including framed images, except for history', t => {
  const readme = readFileSync('README.md', 'utf8').replaceAll('\r\n', '\n');
  const { version, name } = JSON.parse(readFileSync('package.json', 'utf8'));
  const text = npmReadme(snapshot(t, readme), version, commit, name);
  const expected = readme.split(/^## 历史版本$/m)[0].trimEnd()
    .replace('<p align="center"><strong>中文</strong> · <a href="docs/README.en.md">English</a></p>', '**中文** · [English](docs/README.en.md)')
    .replace(/<img [^>]+>/g, tag => '![' + tag.match(/alt="([^"]+)"/)[1] + '](' + tag.match(/src="([^"]+)"/)[1] + ')');
  assert.equal(text.replaceAll('https://raw.githubusercontent.com/zaki-zeyi/dsh-follow/' + commit + '/', '')
    .replaceAll('https://github.com/zaki-zeyi/dsh-follow/blob/' + commit + '/', '').trimEnd(), expected);
  assert.equal((text.match(/!\[/g) ?? []).length, (text.match(/!\[[^\]]+\]\(https:\/\/raw\.githubusercontent\.com\//g) ?? []).length);
});

test('English and Chinese READMEs link back to one another and share the framed screenshots', () => {
  const zh = readFileSync('README.md','utf8').split('## 历史版本')[0];
  const en = readFileSync('docs/README.en.md','utf8');
  const intro = zh.replaceAll('\r\n', '\n').split('\n');
  assert.equal(intro[0], '# 你关注的，才是重要的！');
  assert.match(intro[4], /^# dsh-follow：基于AI Agent的全网资讯追踪平台/);
  const englishIntro = en.replaceAll('\r\n', '\n').split('\n');
  assert.equal(englishIntro[0], '# What you follow matters most!');
  assert.doesNotMatch(en, /Language and Feishu folders|信息追踪平台|行研工作台/);
  assert.match(englishIntro[4], /^# dsh-follow /);
  assert.match(zh, /<p align="center"><strong>中文<\/strong> · <a href="docs\/README\.en\.md">English<\/a><\/p>/);
  assert.match(en, /<p align="center"><a href="\.\.\/README\.md">中文<\/a> · <strong>English<\/strong><\/p>/);
  assert.equal(JSON.parse(readFileSync('locale/zh.json')).meta.detail, 'README.md');
  assert.equal(JSON.parse(readFileSync('locale/en.json')).meta.detail, 'docs/README.en.md');

  const text = packageReadme(en, commit, { directory:'docs', omitHistory:true });
  assert.ok(text.startsWith('# What you follow matters most!\n\n'));
  assert.ok(text.includes('## Project requirements'));
  assert.doesNotMatch(text, /## Release history|View past releases/);
  const repo = 'https://github.com/zaki-zeyi/dsh-follow/blob/' + commit + '/';
  assert.ok(text.includes('[中文](' + repo + 'README.md) · **English**'));
  assert.ok(text.includes('](' + repo + 'docs/plugin-install.md)'));
  assert.doesNotMatch(text, /<(?:a |p |strong|img |h1 )|\/\.\.\//);
  const prefix = 'https://raw.githubusercontent.com/zaki-zeyi/dsh-follow/' + commit + '/';
  const images = [...text.matchAll(/!\[[^\]]+\]\(([^)]+)\)/g)].map(([,url]) => {
    assert.ok(url.startsWith(prefix));
    return url.slice(prefix.length);
  });
  assert.deepEqual(images, [...zh.matchAll(/<img [^>]*src="([^"]+)"/g)].map(([,file]) => file));
});
