import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
function parts(version) {
  assert.match(version, stable, `Expected a stable version: ${version}`);
  const result = version.split('.').map(Number);
  assert.ok(result.every(Number.isSafeInteger), 'Version exceeds safe integer range');
  return result;
}
function compare(a, b) {
  const right = parts(b);
  return parts(a).map((n, i) => n - right[i]).find(n => n !== 0) ?? 0;
}
function git(cwd, args, allowFailure = false) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 90_000 });
  if (!allowFailure && result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr || result.error}`);
  return allowFailure ? result : result.stdout.trim();
}
function json(cwd, name) { return JSON.parse(readFileSync(resolve(cwd, name), 'utf8')); }
function writeJson(cwd, name, value) { writeFileSync(resolve(cwd, name), JSON.stringify(value, null, 2) + '\n'); }

// Run only in a dedicated, clean CI checkout. Push is always fast-forward;
// concurrent main changes cause a fresh preparation, never a force push.
export async function prepareRelease({ cwd, latestRelease, repository, beforePush = async () => {} }) {
  assert.match(repository, /^[\w.-]+\/[\w.-]+$/);
  assert.equal(git(cwd, ['status', '--porcelain']), '', 'Release checkout must be clean');
  for (let attempt = 0; attempt < 3; attempt++) {
    git(cwd, ['fetch', 'origin', 'main', '--tags']);
    git(cwd, ['checkout', '--detach', 'origin/main']);
    const base = git(cwd, ['rev-parse', 'HEAD']);
    const latest = await latestRelease();
    let previous;
    if (latest) {
      assert.equal(latest.draft, false, 'Latest release must be published');
      assert.equal(latest.prerelease, false, 'Latest release must be stable');
      assert.match(latest.tag_name, /^v\d+\.\d+\.\d+$/);
      parts(latest.tag_name.slice(1));
      previous = git(cwd, ['rev-parse', `refs/tags/${latest.tag_name}^{commit}`]);
      if (/^[a-f0-9]{40}$/.test(latest.target_commitish)) {
        assert.equal(previous, latest.target_commitish, 'Release tag differs from its source commit');
      }
      git(cwd, ['merge-base', '--is-ancestor', previous, base]);
      const changes = git(cwd, ['diff', '--name-only', previous, base, '--', '.', ':(exclude)dsh-plugin-index.json']);
      if (!changes) return { needed: false, sha: base, version: latest.tag_name.slice(1) };
    }

    const pkg = json(cwd, 'package.json');
    const lock = json(cwd, 'package-lock.json');
    parts(pkg.version);
    assert.equal(lock.version, pkg.version, 'package-lock version must match package.json');
    assert.equal(lock.packages?.['']?.version, pkg.version, 'Root lock package version must match');
    const reserved = git(cwd, ['tag', '--list']).split('\n')
      .map(tag => /^(?:v|plugin-install-v)(\d+\.\d+\.\d+)$/.exec(tag)?.[1])
      .filter(version => version && stable.test(version)).sort(compare);
    const highest = reserved.at(-1);
    let version = pkg.version;
    if (highest && compare(version, highest) <= 0) {
      const [major, minor, patch] = parts(highest);
      version = `${major}.${minor}.${patch + 1}`;
      parts(version);
    }
    pkg.version = lock.version = lock.packages[''].version = version;
    writeJson(cwd, 'package.json', pkg);
    writeJson(cwd, 'package-lock.json', lock);
    const notes = `docs/release-${version}.md`;
    if (!existsSync(resolve(cwd, notes))) {
      mkdirSync(resolve(cwd, 'docs'), { recursive: true });
      const subjects = git(cwd, ['log', '--format=%s', '--no-merges', ...(previous ? [`${previous}..${base}`] : [base])])
        .split('\n').filter(Boolean).filter(s => !/^(chore\(release\):|Publish DSH plugin index for )/.test(s));
      const changes = [...new Set(subjects)].map(s => `- ${s.replaceAll('<', '&lt;').replaceAll('>', '&gt;')}`).join('\n');
      const source = previous ? `https://github.com/${repository}/compare/${latest.tag_name}...${base}` : `https://github.com/${repository}/commit/${base}`;
      writeFileSync(resolve(cwd, notes), `# 行研工作台 ${version}\n\n${changes || '- 发布当前 main 的完整插件更新。'}\n\n[查看本次源码变更](${source})\n\n安装包通过 Windows 与 macOS 发布校验后提供，发布完成后自动同步 DSH 官方插件索引。\n`);
    }
    git(cwd, ['add', '--', 'package.json', 'package-lock.json', notes]);
    if (git(cwd, ['diff', '--cached', '--name-only'])) git(cwd, ['commit', '-m', `chore(release): prepare v${version}`]);
    const sha = git(cwd, ['rev-parse', 'HEAD']);
    await beforePush(attempt);
    const push = git(cwd, ['push', 'origin', 'HEAD:refs/heads/main'], true);
    if (push.status === 0) return { needed: true, sha, version };
    git(cwd, ['fetch', 'origin', 'main']);
    if (git(cwd, ['rev-parse', 'origin/main']) === base) throw new Error(`Release preparation push failed: ${push.stderr || push.error}`);
  }
  throw new Error('main changed during all three release preparation attempts; retry the workflow');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Use a dedicated GitHub Actions checkout');
  assert.equal(process.env.GITHUB_REF, 'refs/heads/main', 'Only main can publish');
  assert.ok(process.env.GH_TOKEN && process.env.GITHUB_OUTPUT, 'CI token and output file are required');
  const repository = process.env.GITHUB_REPOSITORY;
  const result = await prepareRelease({ cwd: process.cwd(), repository, latestRelease: async () => {
    const response = await fetch(`https://api.github.com/repos/${repository}/releases/latest`, {
      headers: { Authorization: `Bearer ${process.env.GH_TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'dsh-release-preparation' },
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Latest release lookup failed: HTTP ${response.status}`);
    return response.json();
  } });
  for (const [key, value] of Object.entries(result)) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
  console.log(JSON.stringify(result));
}
