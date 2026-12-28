import { ChatHealth } from './chat-health.mjs';
import { probeFeishu } from './feishu-chat-health.mjs';
import { spawn } from 'node:child_process';
import { larkLaunch } from './lark-launch.mjs';
import { isRegisteredFeishuApplication, privateMessageScope, privateMessageEvent as eventKey } from './feishu-application.mjs';

const readyLine = `[event] ready event_key=${eventKey}`;
const gracefulExitMs = 1000;
const sameBinding = (a, b) => a && b && a.appId === b.appId && a.profile === b.profile && a.ownerOpenId === b.ownerOpenId;

// Keep only a fixed number of bytes, never scan/parse an oversized line's tail
// as a new record, and don't let a line that started before readiness finish as one.
function consumeLines(stream, maxBytes, accept, onLine, onTail) {
  const buffer = Buffer.alloc(maxBytes);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let used = 0, discard = false;
  const data = chunk => {
    if (!Buffer.isBuffer(chunk)) chunk = Buffer.from(chunk);
    for (let offset = 0; offset < chunk.length;) {
      const newline = chunk.indexOf(10, offset);
      const end = newline < 0 ? chunk.length : newline;
      if (!discard && (!accept() || used + end - offset > maxBytes)) {
        discard = true;
        used = 0;
      }
      if (!discard) {
        chunk.copy(buffer, used, offset, end);
        used += end - offset;
      }
      if (newline < 0) break;
      const size = used;
      const complete = !discard;
      used = 0;
      discard = false;
      offset = newline + 1;
      if (complete) {
        const textBytes = size > 0 && buffer[size - 1] === 13 ? size - 1 : size;
        let line;
        try { line = decoder.decode(buffer.subarray(0, textBytes)); } catch { continue; }
        onLine(line);
      }
    }
  };
  stream.on('data', data);
  return () => {
    stream.off('data', data);
    if (onTail && used && !discard && accept()) {
      try { onTail(decoder.decode(buffer.subarray(0,used))); } catch { /* Invalid UTF-8. */ }
    }
  };
}

// Do not retain lines, command arguments, account names or server messages.
function classifyListenerLine(run,line) {
  if (!line.trim()) return;
  if (/unknown (command|flag|option)|unrecognized (option|argument)|invalid argument|flag provided but not defined|未知(参数|命令)/i.test(line)) run.issue='arguments';
  else if (/profile.*(missing|not found|does not exist)|not configured|config.*(no such file|not found|missing)|配置不存在|未配置/i.test(line)) run.issue='configuration';
  else if (/invalid (config|profile)|config.*(malformed|invalid|parse error)|failed to (parse|decode) config|配置.*(无效|解析失败)/i.test(line)) run.issue='invalid_config';
  else if (/EACCES|EPERM|read.only file system/i.test(line)) run.issue='filesystem';
  else if (/certificate.*(failed|expired|invalid)|x509:|tls handshake|proxyconnect|proxy authentication/i.test(line)) run.issue='tls_proxy';
  else if (/websocket.*(bad handshake|closed?|failed|disconnect)|unexpected server response|连接已断开/i.test(line)) run.issue='websocket';
  else if (/not subscribed|subscription.*(missing|failed|disabled)|未订阅|事件订阅.*失败/i.test(line)) run.issue='subscription';
  else if (/invalid app[_ ]?(secret|id)|app[_ ]?secret.*(invalid|incorrect)|应用凭证.*无效/i.test(line)) run.issue='app_credentials';
  else if (/address already in use|EADDRINUSE|already running|already locked|端口.*占用/i.test(line)) run.issue='busy';
  else if (/permission denied|access denied|missing.scope|权限不足/i.test(line)) run.issue='access';
  else if (/expired.token|token.*expired|unauthorized|invalid credentials|认证失败/i.test(line)) run.issue='auth';
  else if (/ENOTFOUND|EAI_AGAIN|no such host|ECONN|timed? ?out|network is unreachable/i.test(line)) run.issue='network';
  else if (/^usage\s*:/i.test(line)) run.issue ??= 'usage';
  else run.otherOutput=true;
}

export class FeishuPrivateReportEvents {
  #binding;
  #onEvent;
  #spawnChild;
  #intervalMs;
  #started = false;
  #closed = false;
  #timer;
  #current;
  #onStatus;
  #lastStatus;
  #failedApp;
  #checking;
  #waitingReason;
  #failures = 0;
  #skip = 0;

  #health;
  #owner;
  #probe;
  #record;

  connection() {
    if (!sameBinding(this.#owner, this.#selected())) return null;
    const snapshot = this.#health.snapshot;
    if (this.#current?.permissionDenied) return { ...snapshot, state: 'authorization' };
    if (this.#current?.ready && (this.#current.unknown || snapshot.state === 'connecting')) {
      return { ...snapshot, state: 'listening' };
    }
    return snapshot;
  }

  async #check(run) {
    if (!run.ready || run.checking || run.stopping || !this.#probe) return;
    run.checking = true;
    try {
      const result = await this.#probe(this.#binding, run);
      if (!this.#isCurrent(run)) return;
      run.unknown = result.unknown;
      if (result.missing) {
        if (++run.misses >= 2) {
          this.#failed(run.application, 'listener_missing',run,'probe_missing');
          this.#stop(run);
        }
        return;
      }
      run.misses = 0;
      for (const { at, reason } of result.markers ?? []) {
        if (!reason) this.#health.up(at);
        else if (reason !== 'disconnected' || this.#health.snapshot.state !== 'reconnecting') this.#health.down(reason, at);
        run.checkedThrough = at + 1;
      }
    } catch {
      // Older CLI versions may have no status command or no readable daemon log.
      run.unknown = true;
      run.misses = 0;
    } finally { run.checking = false; }
  }

  #failed(application,operation,run,cause,exitCode,signal) {
    this.#health.down(operation, Date.now(), operation === 'listener_permission' ? 'authorization' : 'reconnecting');
    this.#failedApp = application;
    this.#skip = Math.min(8, 2 ** Math.min(this.#failures++,3)) - 1;
    this.#status('connection_failed',operation,{
      listenerConfig:['configuration','invalid_config','app_credentials'].includes(run?.issue) ? run.issue :
        this.#binding.listenerAuthorization ? 'verified' : 'not_checked',
      listenerCause:run?.permissionDenied ? 'permission' : cause,exitCode,signal,
      listenerIssue:run?.permissionDenied?'scope':run?.issue ?? (run?.otherOutput?'other':'no_output'),
      ready:run?.ready===true,durationMs:run && Date.now()-run.startedAt,
    });
  }

  constructor(binding, onEvent, { spawnChild = spawn, intervalMs = 15000, onStatus, record, probe = binding.json ? probeFeishu : null } = {}) {
    this.#binding = binding;
    this.#probe = probe;
    this.#record = record;
    this.#onEvent = onEvent;
    this.#spawnChild = spawnChild;
    this.#intervalMs = intervalMs;
    this.#onStatus = onStatus;
  }

  #status(status,operation,diagnostic) {
    if (this.#closed || (status === this.#lastStatus && this.#waitingReason===diagnostic?.authorization)) return;
    this.#waitingReason=diagnostic?.authorization;
    this.#lastStatus = status;
    this.#binding.privateChatDisconnected = ['connection_failed','waiting_authorization'].includes(status) ? this.#failedApp : undefined;
    this.#onStatus?.(status,operation,diagnostic);
  }

  start() {
    if (this.#started || this.#closed) return;
    this.#started = true;
    if (this.#binding.preparingCLI) {
      void this.#binding.preparingCLI.then(() => { if (!this.#closed) this.#poll(); });
    } else this.#poll();
  }

  async close() {
    this.#closed = true;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const run = this.#current;
    if (run) {
      this.#stop(run);
      await run.done;
    }
  }

  #selected() {
    try {
      const app = this.#binding.applicationSnapshot();
      if (isRegisteredFeishuApplication(app)) {
        const { mode, appId, profile, ownerOpenId } = app;
        return { mode, appId, profile, ownerOpenId };
      }
    } catch { /* A snapshot read failure is not proof of a binding. */ }
    return null;
  }

  #schedule() {
    if (this.#closed || this.#timer) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#poll();
    }, this.#intervalMs);
    this.#timer.unref?.();
  }

  #poll() {
    const selected = this.#selected();
    const run = this.#current;
    if (this.#failedApp && !sameBinding(this.#failedApp,selected)) {
      this.#failedApp = undefined;
      this.#failures = this.#skip = 0;
      this.#status('waiting_binding');
    }
    if (this.#checking && !sameBinding(this.#checking,selected)) this.#checking=undefined;
    if (run) {
      if (!sameBinding(run.application, selected)) this.#stop(run);
      else void this.#check(run);
    } else if (selected) {
      if (this.#skip) this.#skip--;
      else if (!this.#checking) {
        if (this.#binding.listenerAuthorization) void this.#authorize(Object.freeze(selected));
        else this.#launch(Object.freeze(selected));
      }
    } else this.#status('waiting_binding');
    this.#schedule();
  }

  async #authorize(application) {
    this.#checking=application;
    let authorization;
    try { authorization=await this.#binding.listenerAuthorization(application); }
    catch { authorization='check_failed'; }
    if (this.#checking!==application) return;
    this.#checking=undefined;
    if (this.#closed || this.#current || !sameBinding(application,this.#selected())) return;
    if (authorization==='verified') return this.#launch(application);
    this.#selectOwner(application);
    this.#failedApp=application;
    const blocked=['authorization','policy','mismatch'].includes(authorization);
    this.#health.down(authorization,Date.now(),blocked ? 'authorization' : 'reconnecting');
    this.#status('waiting_authorization','listener_verify',{authorization});
    // Definitive denials are cached by FeishuBinding. Re-check transient
    // failures with backoff, without starting a doomed consume process.
    if (!blocked) this.#skip=Math.min(8,2**Math.min(this.#failures++,3))-1;
  }

  #selectOwner(application) {
    if (!sameBinding(this.#owner, application)) {
      this.#owner = application;
      this.#health = new ChatHealth(this.#record);
    }
  }

  #launch(application) {
    this.#selectOwner(application);
    let child;
    try {
      const args = this.#binding.selectedArgs(['event', 'consume', eventKey, '--as', 'bot'], application);
      const launch = larkLaunch(this.#binding.command ?? 'lark-cli', args);
      child = this.#spawnChild(launch.command, launch.args, {
        shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' },
      });
    } catch { this.#failed(application,'listener_spawn',null,'spawn'); return; }
    const run = { child, application, startedAt: Date.now(), controller: new AbortController(), misses: 0, ready: false, stopping: false };
    run.done = new Promise(resolve => { run.resolve = resolve; });
    this.#current = run;

    const finish = (code,signal) => {
      if (this.#current !== run) return;
      run.controller.abort();
      this.#current = undefined;
      run.detachStderr();
      if (!run.stopping) this.#failed(application,run.permissionDenied?'listener_permission':
        run.ready?'listener_disconnected':run.spawnFailed?'listener_spawn':'listener_startup',
        run,run.spawnFailed ? 'spawn' : 'exit',code,signal);
      clearTimeout(run.killTimer);
      clearTimeout(run.startupTimer);
      run.detachStdout();
      run.resolve();
      // Give failed launches and exited listeners a full interval before trying again.
      clearTimeout(this.#timer);
      this.#timer = undefined;
      this.#schedule();
    };
    run.startupTimer = setTimeout(() => {
      if (run.ready || !this.#isCurrent(run)) return;
      this.#failed(application,run.permissionDenied?'listener_permission':'listener_startup',run,'timeout');
      this.#stop(run);
    }, 60_000);
    run.startupTimer.unref?.();
    child.once('exit', finish);
    child.once('close', finish); // Also emitted for asynchronous spawn failures.
    const streamFailed = (cause='process_error') => {
      if (run.stopping || this.#current !== run) return;
      this.#failed(application,run.ready?'listener_disconnected':'listener_startup',run,cause);
      this.#stop(run);
    };
    child.on('error', error => {
      if (error?.code==='ENOENT') run.issue='executable_missing';
      if (['EACCES','EPERM'].includes(error?.code)) run.issue='filesystem';
      if (child.pid == null && !run.stopping) { run.spawnFailed=true; finish(); }
      else streamFailed();
    });
    for (const pipe of ['stdin','stdout','stderr']) child[pipe].on('error', () => streamFailed(pipe));

    run.detachStdout = consumeLines(child.stdout, 64 * 1024, () => run.ready && !run.stopping, line => {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (!event || typeof event !== 'object' || Array.isArray(event) || event.type !== eventKey || !this.#isCurrent(run)) return;
      this.#health.up();
      run.unknown = false;
      try { Promise.resolve(this.#onEvent(event, application)).catch(() => {}); }
      catch { /* Never log event contents or callback errors. */ }
    });
    run.detachStderr = consumeLines(child.stderr, 4096, () => !run.stopping, line => {
      classifyListenerLine(run,line);
      // Only a denial naming the exact receive scope warrants a repair prompt.
      // Do not persist CLI diagnostics, which may contain account details.
      if (line.includes(privateMessageScope) && /99991672|access denied|missing[ _-]scope|permission denied|权限不足|缺少权限|未开通/i.test(line)
        && this.#isCurrent(run)) {
        run.permissionDenied = true;
        this.#binding.privateChatPermissionIssue = application;
      }
      if (!run.ready && line === readyLine && this.#isCurrent(run)) {
        this.#binding.privateChatPermissionIssue = undefined;
        run.ready = true;
        delete run.issue;
        run.otherOutput=false;
        clearTimeout(run.startupTimer);
        this.#failedApp = undefined;
        this.#failures = this.#skip = 0;
        if (this.#waitingReason) this.#health.up();
        this.#status('ready');
        void this.#check(run);
      }
    },line=>classifyListenerLine(run,line));
  }

  #isCurrent(run) {
    if (this.#closed || this.#current !== run || run.stopping) return false;
    // A setting can change between polls, including between lines in one chunk.
    if (sameBinding(run.application, this.#selected())) return true;
    this.#stop(run);
    return false;
  }

  #stop(run) {
    if (this.#current !== run || run.stopping) return;
    clearTimeout(run.startupTimer);
    run.controller.abort();
    run.stopping = true; // Fence both streams before requesting shutdown.
    run.killTimer = setTimeout(() => {
      try { run.child.kill('SIGTERM'); } catch { /* Never replace a child that has not exited. */ }
    }, gracefulExitMs);
    try { run.child.stdin.end(); } catch { /* Fall back to SIGTERM. */ }
  }
}
