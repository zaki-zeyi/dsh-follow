import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createDshPluginIndex } from './write-dsh-plugin-index.mjs';
import { newerVersion } from './release-validation.mjs';

const file = 'dsh-plugin-index.json';
const branch = 'automation/dsh-discovery-index';
const email = '41898282+github-actions[bot]@users.noreply.github.com';
const repo = 'zaki-zeyi/dsh-industry-research';
const indexVersion = index => index.plugins?.find(item => item.name === 'dsh-industry-research')?.versions?.[0]?.version;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export async function publishIndex(version, io) {
  const release = io.loadRelease(`v${version}`);
  const asset = release.assets?.find(item => item.name === 'update-manifest.json');
  if (!asset?.browser_download_url) throw new Error('Published update manifest missing');
  if (release.tag_name !== `v${version}`) throw new Error('Release tag does not match the prepared version');
  const bytes = await io.loadManifest(asset.browser_download_url);
  const index = createDshPluginIndex(release, bytes, io.loadInstallerRef(`plugin-install-v${version}`));

  const { base, pending, pendingOnBase } = io.fetchHeads();
  const current = io.readIndex(base);
  if (newerVersion(indexVersion(current), version) || same(current, index)) {
    return { status: 'already-current', version: indexVersion(current) };
  }
  const queued = pending && io.readIndex(pending);
  if (queued && newerVersion(indexVersion(queued), version)) {
    return { status: 'superseded', version: indexVersion(queued) };
  }
  if (!same(queued, index) || !pendingOnBase) {
    io.writeBranch(base, pending, JSON.stringify(index, null, 2) + '\n', version);
  }
  const pullRequest = io.ensurePullRequest();
  return { status: 'awaiting-merge', version, pullRequest };
}

export function indexGit(cwd) {
  const git = (args, options) => execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 60_000, ...options }).trim();
  const branchRef = `refs/heads/${branch}`;
  const tracked = name => `refs/remotes/origin/${name}`;
  return {
    fetchHeads() {
      const pending = git(['ls-remote', '--heads', 'origin', branchRef]);
      const depth = git(['rev-parse', '--is-shallow-repository']) === 'true' ? ['--unshallow'] : [];
      git(['fetch', '--no-tags', ...depth, 'origin', `+refs/heads/main:${tracked('main')}`,
        ...(pending ? [`+${branchRef}:${tracked(branch)}`] : [])]);
      const base = git(['rev-parse', tracked('main')]);
      const head = pending ? git(['rev-parse', tracked(branch)]) : null;
      const fork = head && git(['merge-base', base, head]);
      const changed = fork && git(['diff', '--name-only', fork, head]);
      if (changed && changed !== file) {
        throw new Error(`Refusing to modify ${branch}: it contains non-index changes`);
      }
      return { base, pending: head, pendingOnBase: fork === base };
    },
    readIndex: sha => JSON.parse(git(['show', `${sha}:${file}`])),
    writeBranch(base, pending, content, version) {
      const temp = mkdtempSync(join(tmpdir(), 'dsh-index-'));
      try {
        // Exact current main tree plus the generated file. Keep the previous
        // automation tip as a parent so publication never needs a force push.
        const options = { env: { ...process.env, GIT_INDEX_FILE: join(temp, 'index') } };
        git(['read-tree', base], options);
        const blob = git(['hash-object', '-w', '--stdin'], { input: content });
        git(['update-index', '--cacheinfo', `100644,${blob},${file}`], options);
        const tree = git(['write-tree'], options);
        const parents = pending && pending !== base ? ['-p', pending] : [];
        const commit = git(['-c', 'user.name=github-actions[bot]', '-c', `user.email=${email}`,
          'commit-tree', tree, '-p', base, ...parents, '-m', `Sync verified DSH Discover index for v${version}`]);
        git(['push', 'origin', `${commit}:${branchRef}`]);
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  if (!process.env.GH_TOKEN) throw new Error('GH_TOKEN is required');
  const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', timeout: 30_000 }).trim();
  const api = path => JSON.parse(gh('api', `repos/${repo}/${path}`));
  const result = await publishIndex(version, {
    ...indexGit(process.cwd()),
    loadRelease: tag => api(`releases/tags/${tag}`),
    loadInstallerRef: tag => api(`git/ref/tags/${tag}`),
    loadManifest: async url => {
      const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error(`Update manifest: HTTP ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    },
    ensurePullRequest() {
      const pulls = `repos/${repo}/pulls`;
      const list = () => gh('api', '--method', 'GET', pulls, '-f', 'base=main',
        '-f', `head=${repo.split('/')[0]}:${branch}`, '-f', 'state=open', '--jq', '.[0].html_url // empty');
      const existing = list();
      if (existing) return existing;
      try {
        return gh('api', '--method', 'POST', pulls, '-f', 'base=main', '-f', `head=${branch}`,
          '-f', 'title=同步 DSH「发现」插件索引', '-f', 'body=' + [
            'This is by an automated agent, not a human.', '',
            '仅更新 DSH「发现」索引，指向已验证的不可变 Release 的固定 Git 安装提交。',
            '待 Windows / macOS 验收通过后人工合入。合入后，用户可在原「发现」地址看到新版。',
          ].join('\n'), '--jq', '.html_url');
      } catch (error) {
        const created = list();
        if (created) return created;
        throw new Error('Could not open the index PR. Check Actions PR creation permissions or open it from the generated automation branch.', { cause: error });
      }
    },
  });
  console.log(JSON.stringify(result));
  if (result.pullRequest && process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `DSH Discover index v${result.version}: ${result.pullRequest} (awaiting checks and human merge)\n`);
  }
}
