import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { npmCommand } from './npm-command.mjs';

// The official 0.2.2-rc.5 host requires Node >=24.9 and has native fixed-Git updates.
// Run from a verified `npm run plugin:pack` build; the candidate is the exact packaged directory.
const artifacts = resolve(import.meta.dirname, '../artifacts');
const cli = process.env.DSH_CLI_PATH && resolve(process.env.DSH_CLI_PATH);
assert.ok(cli && existsSync(cli), 'Set DSH_CLI_PATH to the official @deepseek-ai/dsh@0.2.2-rc.5 lib/bin.js');
const { name, version: target, directory, zipFilename, zipSha256 } = JSON.parse(readFileSync(resolve(artifacts, 'plugin-release.json')));
assert.equal(name, JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).name);
assert.match(target, /^\d+\.\d+\.\d+$/);
const archive = readFileSync(resolve(artifacts, zipFilename));
assert.equal(createHash('sha256').update(archive).digest('hex'), zipSha256, 'The native candidate ZIP must be the verified package');
const { extractDesktopZip } = await import('./desktop-archive.mjs');
// Optional: repeat the migration with a separately checksum-verified, historical desktop ZIP.
const baselineZip = process.env.DSH_UPDATE_BASELINE_ZIP && resolve(process.env.DSH_UPDATE_BASELINE_ZIP);
const rejected = target.replace(/\d+$/, patch => String(Number(patch) + 1));
const repository = 'https://dsh-native-acceptance.invalid/fixture/dsh-industry-research';
const temp = mkdtempSync(resolve(tmpdir(), 'dsh-up-'));
const repo = resolve(temp, 'git'), profile = resolve(temp, 'profiles/acceptance');
const config = resolve(temp, 'git-config');
// Isolate git configuration and pnpm store; never rewrite GitHub or touch a developer profile.
const env = { ...process.env, DSH_HOME: temp, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0', npm_config_store_dir: resolve(temp, 'store') };
const git = (args, cwd = repo) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', ...args],
  { cwd, env, encoding: 'utf8', timeout: 120_000, windowsHide: true }).trim();
const writeJSON = (path, value) => writeFileSync(path, JSON.stringify(value));
const diagnostics = resolve(artifacts, 'diagnostics');
const server = createServer();
try {
  // A clean runner may have no pnpm on PATH. Use the installed CLI's package-manager
  // option just as the desktop launcher does, with an isolated, pinned pnpm entry.
  const tools = resolve(temp, 'tools');
  const npm = npmCommand(['install', '--prefix', tools, 'pnpm@11.28.5', '--ignore-scripts', '--no-audit', '--no-fund']);
  execFileSync(npm.command, npm.args, { cwd: temp, timeout: 120_000, stdio: 'inherit', windowsHide: true });
  const pnpm = resolve(tools, 'node_modules/pnpm/bin/pnpm.mjs');
  assert.ok(existsSync(pnpm), 'Pinned pnpm entry is missing');
  const launcher = resolve(temp, 'run-dsh.mjs');
  writeFileSync(launcher, `import { runCli } from ${JSON.stringify(pathToFileURL(cli).href)};\n` +
    `await runCli({ packageManager: { command: process.execPath, args: [${JSON.stringify(pnpm)}], env: {} } });\n`);

  const expanded = resolve(temp, 'zip');
  extractDesktopZip(resolve(artifacts, zipFilename), expanded);
  const targetDirectory = resolve(expanded, directory);
  mkdirSync(repo);
  mkdirSync(profile, { recursive: true });
  writeJSON(resolve(profile, 'package.json'), { name: 'native-update-acceptance', private: true, dependencies: {},
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-experimental-plugin-market-bundle'] } } });
  writeFileSync(resolve(profile, 'pnpm-workspace.yaml'), 'packages:\n  - .\nnodeLinker: hoisted\nautoInstallPeers: false\n');
  git(['init', '--initial-branch=main']);
  // Discover requires HTTPS origins. Git itself fetches real commits via an isolated URL mapping to the local repo.
  git(['config', '--file', config, `url.${pathToFileURL(repo).href}.insteadOf`, `${repository}.git`]);
  const commit = (version, worktree) => {
    const tree = [`--git-dir=${resolve(repo, '.git')}`, `--work-tree=${worktree}`];
    git([...tree, 'add', '--force', '--all'], worktree);
    git([...tree, '-c', 'user.name=DSH CI', '-c', 'user.email=ci@example.invalid', 'commit', '-m', version], worktree);
    return git(['rev-parse', 'HEAD']);
  };
  const manifestPath = resolve(targetDirectory, 'package.json'), targetBytes = readFileSync(manifestPath);
  const manifest = JSON.parse(targetBytes);
  assert.equal(manifest.name, name); assert.equal(manifest.version, target);
  let base = `${target}-ci.0`, baseCommit;
  if (baselineZip) {
    const expandedBase = resolve(temp, 'baseline');
    extractDesktopZip(baselineZip, expandedBase);
    const [entry, ...otherEntries] = readdirSync(expandedBase);
    assert.ok(entry && otherEntries.length === 0, 'Expected a desktop ZIP with one plugin directory');
    const baseline = resolve(expandedBase, entry);
    const oldManifest = JSON.parse(readFileSync(resolve(baseline, 'package.json')));
    assert.equal(oldManifest.name, name, 'Native in-place Git updates need a baseline with the same package name');
    assert.match(oldManifest.version, /^\d+\.\d+\.\d+$/);
    base = oldManifest.version;
    baseCommit = commit(base, baseline);
  } else {
    writeJSON(manifestPath, { ...manifest, version: base });
    baseCommit = commit(base, targetDirectory);
    writeFileSync(manifestPath, targetBytes);
  }
  const targetCommit = commit(target, targetDirectory);
  assert.notEqual(baseCommit, targetCommit);
  const indexed = { base: { version: base, commit: baseCommit }, target: { version: target, commit: targetCommit },
    // Advertise a mismatched version to make the real manager reject a checked-out package and restore the target.
    rejected: { version: rejected, commit: baseCommit } };
  server.on('request', (req, res) => {
    const item = indexed[req.url?.slice(1)];
    if (!Object.hasOwn(indexed, req.url?.slice(1))) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ format: 1, title: 'Native acceptance fixture',
      plugins: [{ name, title: name, versions: [{ version: item.version, publishTimestamp: 1,
        source: { type: 'git', url: repository, commit: item.commit } }] }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const indexes = Object.fromEntries(Object.keys(indexed).map(label => [label, `${origin}/${label}`]));
  mkdirSync(diagnostics, { recursive: true });
  for (const phase of ['update', 'restart']) {
    const result = resolve(temp, `${phase}.json`), patch = resolve(temp, 'patch.json');
    writeJSON(patch, [
      { id: 'dsh-industry-research', config: { dataDir: resolve(temp, 'data'), mode: 'demo' } },
      { id: 'plugin-market', config: { indexes: Object.values(indexes) } },
      { insert: [{ id: 'native-acceptance', name: resolve(import.meta.dirname, 'fixtures/native-update-probe.mjs'),
        config: { result, phase, profile, indexes, indexed, name } }] },
    ]);
    const child = spawn(process.execPath, ['--expose-internals', launcher, '--profile', 'acceptance', '--patch', patch, '--no-open', '--port', '0'],
      { cwd: temp, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '', childError;
    const closed = new Promise(done => child.once('close', done));
    child.on('error', error => { childError = error; });
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log = (log + chunk).slice(-50_000); });
    try {
      const deadline = Date.now() + 8 * 60_000;
      while (!existsSync(result) && child.exitCode === null && !child.signalCode && !childError && Date.now() < deadline) await delay(200);
      if (childError) throw childError;
      assert.ok(existsSync(result), `${phase}: Native DSH exited or timed out (${child.exitCode ?? child.signalCode ?? 'timeout'})`);
      const evidence = JSON.parse(readFileSync(result));
      assert.equal(evidence.ok, true, evidence.error);
      assert.equal(evidence.pid, child.pid, 'The expected DSH host process performed the checks');
      writeJSON(resolve(diagnostics, `native-update-${phase}.json`), evidence);
      console.log(`PASS: ${phase} ${base} -> ${target} at ${targetCommit}`);
    } finally {
      const redacted = log.replace(/([?&]token=)[^\s&]+/g, '$1[redacted]');
      writeFileSync(resolve(diagnostics, `native-update-${phase}.log`), redacted);
      if (child.exitCode === null && !child.signalCode) child.kill();
      const timer = new AbortController();
      const stopped = await Promise.race([closed.then(() => true), delay(5_000, false, { signal: timer.signal })]);
      timer.abort();
      if (!stopped) { child.kill('SIGKILL'); await closed; }
    }
  }
} finally {
  server.close();
  rmSync(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
}
