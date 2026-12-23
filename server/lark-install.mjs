import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { chmod, link, lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { managedLarkDirectory, managedLarkPath, LARK_VERSION } from './lark-launch.mjs';

// Pin the upstream release digests in source, independent of the binary mirror.
// Never trust a checksum, version or executable URL supplied by a request.
export { LARK_VERSION };
const registryHost = 'registry.npmmirror.com';
const assetHosts = new Set([registryHost, 'cdn.npmmirror.com']);
const hashes = Object.freeze({
  'darwin-amd64': '7f5d442e5da3ae62b03a5b552880b651637b16b2eed91b588afaca6d72a6643a',
  'darwin-arm64': 'd068a27f608335016a8a7fb1b3cd1fccfb96bda92075a027e2bf1c4c23134e30',
  'linux-amd64': 'cd7363f731c9e5dd2becd909837922cffea8aad229d581a84eb13c6aa0ce6808',
  'linux-arm64': '166e95ffaec34f82123f50316480250329884c09e71a6f92313047e2c5c3fa5d',
  'linux-riscv64': '44ac87c24dab31c840abf0c7fe7cd7ad5b88b5b72b876c5fac866527b0d48022',
  'windows-amd64': '93118ca1992b4e5f1a40c14301f6fbde703d5e9160a9113099e409b4bd1c1d8d',
  'windows-arm64': '69bdaad4925567165086109b2ee02352dc81dc6b90e994095b14638e5cb8709e',
});
export function larkRelease(platform = process.platform, arch = process.arch) {
  if (!managedLarkDirectory({platform, arch})) return null;
  const os = platform === 'win32' ? 'windows' : platform;
  const key = `${os}-${arch === 'x64' ? 'amd64' : arch}`;
  if (!Object.hasOwn(hashes, key)) return null;
  const name = `lark-cli-${LARK_VERSION}-${key}.${platform === 'win32' ? 'zip' : 'tar.gz'}`;
  return { url: `https://${registryHost}/-/binary/lark-cli/v${LARK_VERSION}/${name}`, sha256: hashes[key], binary: platform === 'win32' ? 'lark-cli.exe' : 'lark-cli' };
}

async function download(asset, file, fetchImpl, signal, progress) {
  let url = new URL(asset.url);
  for (let hop = 0; hop <= 3; hop++) {
    if (url.protocol !== 'https:' || !assetHosts.has(url.hostname) || url.username || url.password || url.port) throw Error('untrusted release redirect');
    progress.phase=hop ? "redirect" : "headers";
    delete progress.status;
    const response = await fetchImpl(url, { signal, redirect: 'manual', credentials: 'omit' });
    progress.status=response.status;
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get('location'); if (!location) throw Error('invalid release redirect');
      url = new URL(location, url); continue;
    }
    if (response.status !== 200 || !response.body) { await response.body?.cancel(); throw Object.assign(Error('release unavailable'),{status:response.status}); }
    const hash = createHash('sha256'); let size = 0;
    const verify = new Transform({ transform(chunk, _encoding, done) {
      size += chunk.length; if (size > 32 * 1024 * 1024) return done(Error('release archive too large'));
      hash.update(chunk); done(null, chunk);
    } });
    progress.phase="body";
    await pipeline(response.body, verify, createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal });
    progress.phase="integrity";
    if (hash.digest('hex') !== asset.sha256) throw Object.assign(Error('release integrity mismatch'),{code:'INTEGRITY_MISMATCH'});
    return;
  }
  throw Error('too many release redirects');
}
async function downloadWithRetry(asset,file,fetchImpl,timeoutMs) {
  let firstFailure;
  for (let attempt=0;;attempt++) {
    const signal=AbortSignal.timeout(timeoutMs), progress={};
    try {
      await download(asset,file,fetchImpl,signal,progress);
      return {retries:attempt,firstFailure};
    } catch (cause) {
      // Fetch and pipeline can wrap the deadline in different kinds of errors.
      const code=cause?.cause?.code ?? cause?.code;
      const timeout=signal.aborted ? 'deadline' :
        ['ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT'].includes(code) ||
          cause?.name==='TimeoutError' || cause?.cause?.name==='TimeoutError' ? 'transport' : 'none';
      const failure={...progress,timeout};
      firstFailure ??= failure;
      const transient=progress.phase!=='integrity' && (timeout!=='none' || cause?.name==='AbortError' ||
        [408,429,500,502,503,504].includes(cause?.status) ||
        ['ECONNRESET','ECONNREFUSED','ENETUNREACH','EAI_AGAIN','UND_ERR_SOCKET'].includes(code));
      if (!transient || attempt>=2) {
        const error=timeout!=='none' ? Object.assign(new Error('release download timed out',{cause}),{name:'TimeoutError',code:'ETIMEDOUT'}) :
          cause instanceof Error ? cause : Error('release download failed');
        throw Object.assign(error,{downloadRetries:attempt,downloadFailure:failure,firstFailure});
      }
      await rm(file,{force:true});
      await wait(attempt ? 1200 : 300);
    }
  }
}
const exec = promisify(execFile);
// Both paths are backend-owned. Called only after verifying the entire archive;
// even then extract exactly the fixed member into the private staging directory.
export async function publishVerifiedLarkArchive(cwd, bin, platform) {
  const name = platform === 'win32' ? 'lark-cli.exe' : 'lark-cli';
  // Windows 10/11 supplies bsdtar, which reads ZIP natively. No PowerShell,
  // shell/shim, npm lifecycle scripts, arbitrary PATH or archive member paths.
  const windows = platform === 'win32';
  const env = windows ? { SystemRoot: process.env.SystemRoot, PATH: join(process.env.SystemRoot, 'System32') } : { PATH: '/usr/bin:/bin' };
  // Windows bsdtar can lose Unicode in argv. Node sets the working directory
  // with the wide-character API; pass only fixed ASCII member/archive names.
  const unpack = tar => exec(tar, [windows ? '-xf' : '-xzf', 'release.archive', name], { cwd, env, timeout: 30000, windowsHide: true, maxBuffer: 16384 });
  if (windows) await unpack(join(process.env.SystemRoot, 'System32', 'tar.exe'));
  else try { await unpack('/usr/bin/tar'); } catch (e) { if (e.code !== 'ENOENT') throw e; await unpack('/bin/tar'); }
  const binary = join(cwd, name), entry = await lstat(binary);
  if (!entry.isFile() || !entry.size) throw Error('invalid release binary');
  await chmod(binary, 0o700);
  // Atomic no-replace publication; another process or user install wins.
  try { await link(binary, join(bin, name)); } catch (e) { if (e.code !== 'EEXIST') throw e; }
}
async function userBin(home, parts) {
  const root = await realpath(home); let dir = root;
  for (const part of parts) {
    dir = join(dir, part);
    try { await mkdir(dir, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    dir = await realpath(dir);
    const rel = relative(root, dir);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw Error('user bin outside home');
  }
  return dir;
}
const pending = new Map();
// Readers and scheduled document writes may join an existing download.
// A read or a status poll must never initiate an install.
export function pendingLarkInstall() {
  return pending.get(managedLarkPath());
}
export function installLarkCli({ home = homedir(), platform = process.platform, arch = process.arch, fetchImpl = fetch, downloadTimeoutMs = 90000 } = {}) {
  const asset = larkRelease(platform, arch); if (!asset) throw Error('unsupported platform');
  const parts = managedLarkDirectory({platform, arch});
  const key = managedLarkPath({home, platform, arch});
  if (!pending.has(key)) pending.set(key, (async () => {
    let step = 'directory';
    try {
      const bin = await userBin(home, parts), target = join(bin, asset.binary);
      try { if (!(await lstat(target)).isFile()) throw Error('invalid managed CLI target'); return; } catch (e) { if (e.code !== 'ENOENT') throw e; }
      if (platform==='win32') {
        step='extractor';
        const tar=await lstat(join(process.env.SystemRoot ?? '', 'System32','tar.exe'));
        if (!tar.isFile()) throw Object.assign(Error('invalid archive extractor'),{code:'ENOENT'});
      }
      const stage = await mkdtemp(join(bin, '.lark-install-'));
      try {
        step = 'download';
        const file = join(stage, 'release.archive'); const downloadResult=await downloadWithRetry(asset, file, fetchImpl, downloadTimeoutMs);
        step = 'install';
        await publishVerifiedLarkArchive(stage, bin, platform);
        step = 'verify';
        const entry=await lstat(target);
        if (!entry.isFile() || !entry.size) throw Object.assign(Error('invalid published CLI'),{code:'INTEGRITY_MISMATCH'});
        step = 'cleanup';
        return downloadResult;
      } finally { await rm(stage, { recursive: true, force: true }); }
    } catch (error) {
      if (error instanceof Error) error.installStep=step;
      throw error;
    }
  })().finally(() => pending.delete(key)));
  return pending.get(key);
}
