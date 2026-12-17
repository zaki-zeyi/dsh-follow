import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { npmReadme } from '../scripts/npm-readme.mjs';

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
