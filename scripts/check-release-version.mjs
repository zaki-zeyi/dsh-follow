import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const parts = version => {
  assert.match(version, stable, 'Use a stable x.y.z release version');
  const values = version.split('.').map(Number);
  assert.ok(values.every(Number.isSafeInteger), 'Version exceeds safe integer range');
  return values;
};
const compare = (a, b) => {
  const right = parts(b);
  return parts(a).map((n, i) => n - right[i]).find(n => n) ?? 0;
};

export function checkReleaseVersion(cwd, base) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
  const sha = git('rev-parse', 'HEAD');
  const pkg = JSON.parse(readFileSync(resolve(cwd, 'package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(resolve(cwd, 'package-lock.json'), 'utf8'));
  const version = pkg.version;
  parts(version);
  assert.equal(lock.version, version, 'package-lock version must match package.json');
  assert.equal(lock.packages?.['']?.version, version, 'Root lock package version must match');
  const noSourceChanges = from => !git('diff', '--name-only', from, sha, '--', '.', ':(exclude)dsh-plugin-index.json');
  // Ignore historical Discover index-only edits when comparing source revisions.
  if (base && /^[a-f0-9]{40}$/.test(base) && !/^0+$/.test(base) && noSourceChanges(base)) {
    return { needed: false, version, sha };
  }
  if (base && /^[a-f0-9]{40}$/.test(base) && !/^0+$/.test(base)) {
    const baseVersion = JSON.parse(git('show', `${base}:package.json`)).version;
    assert.ok(compare(version, baseVersion) > 0,
      `Source updates must increase the main version beyond ${baseVersion}, including versions still awaiting publication`);
  }
  const tags = git('tag', '--list').split('\n');
  if (tags.includes(`v${version}`) && noSourceChanges(`refs/tags/v${version}`)) {
    return { needed: false, version, sha };
  }
  const reserved = tags.map(tag => /^(?:v|plugin-install-v)(\d+\.\d+\.\d+)$/.exec(tag)?.[1])
    .filter(value => value && stable.test(value)).sort(compare);
  const latest = reserved.at(-1);
  assert.ok(!latest || compare(version, latest) > 0,
    `Every source update needs a new version: ${version} is already reserved; increase package.json and package-lock.json beyond ${latest}`);
  const notes = resolve(cwd, `docs/release-${version}.md`);
  assert.ok(existsSync(notes) && readFileSync(notes, 'utf8').trim(), `Release notes missing: docs/release-${version}.md`);
  const readmePath = resolve(cwd, 'README.md');
  assert.ok(existsSync(readmePath), 'Release summary missing: README.md');
  const readme = readFileSync(readmePath, 'utf8');
  const sections = readme.split(/(?=^#{1,2}[ \t]+)/m);
  const summaries = sections.filter(section => /^##[ \t]+最新版本 · v/.test(section));
  const [heading, ...lines] = (summaries[0] ?? '').split(/\r?\n/);
  assert.ok(summaries.length === 1 && heading.replace(/^##[ \t]+/, '').trim() === `最新版本 · v${version}`,
    `README.md must contain exactly one release section for v${version}`);
  assert.ok(lines.some(line => /^-\s+\S/.test(line)), `README.md needs a release highlight for v${version}`);
  return { needed: true, version, sha };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const base = process.env.RELEASE_BASE_SHA || (process.argv.includes('--pr-check')
    ? execFileSync('git', ['rev-parse', 'origin/main'], { encoding: 'utf8', windowsHide: true }).trim() : undefined);
  const result = checkReleaseVersion(process.cwd(), base);
  if (process.env.GITHUB_OUTPUT) {
    for (const [key, value] of Object.entries(result)) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
  }
  console.log(JSON.stringify(result));
}
