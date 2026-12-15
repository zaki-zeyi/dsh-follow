import { spawn } from 'node:child_process';
import { larkLaunch } from './lark-launch.mjs';
import { isRegisteredFeishuApplication, privateMessageScope, privateMessageEvent as eventKey } from './feishu-application.mjs';

const readyLine = `[event] ready event_key=${eventKey}`;
const gracefulExitMs = 1000;
const sameBinding = (a, b) => a && b && a.appId === b.appId && a.profile === b.profile && a.ownerOpenId === b.ownerOpenId;

// Keep only a fixed number of bytes, never scan/parse an oversized line's tail
// as a new record, and don't let a line that started before readiness finish as one.
function consumeLines(stream, maxBytes, accept, onLine) {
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
  return () => stream.off('data', data);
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
  #failures = 0;
  #skip = 0;

  #failed(application,operation) {
    this.#failedApp = application;
    this.#skip = Math.min(8, 2 ** Math.min(this.#failures++,3)) - 1;
    this.#status('connection_failed',operation);
  }

  constructor(binding, onEvent, { spawnChild = spawn, intervalMs = 15000, onStatus } = {}) {
    this.#binding = binding;
    this.#onEvent = onEvent;
    this.#spawnChild = spawnChild;
    this.#intervalMs = intervalMs;
    this.#onStatus = onStatus;
  }

  #status(status,operation) {
    if (this.#closed || status === this.#lastStatus) return;
    this.#lastStatus = status;
    this.#binding.privateChatDisconnected = status==='connection_failed' ? this.#failedApp : undefined;
    this.#onStatus?.(status,operation);
  }

  start() {
    if (this.#started || this.#closed) return;
    this.#started = true;
    this.#poll();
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
    if (run) {
      if (!sameBinding(run.application, selected)) this.#stop(run);
    } else if (selected) {
      if (this.#skip) this.#skip--;
      else this.#launch(Object.freeze(selected));
    } else this.#status('waiting_binding');
    this.#schedule();
  }

  #launch(application) {
    let child;
    try {
      const args = this.#binding.selectedArgs(['event', 'consume', eventKey, '--as', 'bot'], application);
      const launch = larkLaunch(this.#binding.command ?? 'lark-cli', args);
      child = this.#spawnChild(launch.command, launch.args, {
        shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' },
      });
    } catch { this.#failed(application,'listener_spawn'); return; }
    const run = { child, application, ready: false, stopping: false };
    run.done = new Promise(resolve => { run.resolve = resolve; });
    this.#current = run;

    const finish = () => {
      if (this.#current !== run) return;
      this.#current = undefined;
      if (!run.stopping) this.#failed(application,run.permissionDenied?'listener_permission':
        run.ready?'listener_disconnected':run.spawnFailed?'listener_spawn':'listener_startup');
      clearTimeout(run.killTimer);
      clearTimeout(run.startupTimer);
      run.detachStdout();
      run.detachStderr();
      run.resolve();
      // Give failed launches and exited listeners a full interval before trying again.
      clearTimeout(this.#timer);
      this.#timer = undefined;
      this.#schedule();
    };
    run.startupTimer = setTimeout(() => {
      if (run.ready || !this.#isCurrent(run)) return;
      this.#failed(application,run.permissionDenied?'listener_permission':'listener_startup');
      this.#stop(run);
    }, 60_000);
    run.startupTimer.unref?.();
    child.once('exit', finish);
    child.once('close', finish); // Also emitted for asynchronous spawn failures.
    const streamFailed = () => {
      if (run.stopping || this.#current !== run) return;
      this.#failed(application,run.ready?'listener_disconnected':'listener_startup');
      this.#stop(run);
    };
    child.on('error', () => {
      if (child.pid == null && !run.stopping) { run.spawnFailed=true; finish(); }
      else streamFailed();
    });
    for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe.on('error', streamFailed);

    run.detachStdout = consumeLines(child.stdout, 64 * 1024, () => run.ready && !run.stopping, line => {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (!event || typeof event !== 'object' || Array.isArray(event) || event.type !== eventKey || !this.#isCurrent(run)) return;
      try { Promise.resolve(this.#onEvent(event, application)).catch(() => {}); }
      catch { /* Never log event contents or callback errors. */ }
    });
    run.detachStderr = consumeLines(child.stderr, 4096, () => !run.stopping, line => {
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
        clearTimeout(run.startupTimer);
        this.#failedApp = undefined;
        this.#failures = this.#skip = 0;
        this.#status('ready');
      }
    });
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
    run.stopping = true; // Fence both streams before requesting shutdown.
    run.killTimer = setTimeout(() => {
      try { run.child.kill('SIGTERM'); } catch { /* Never replace a child that has not exited. */ }
    }, gracefulExitMs);
    try { run.child.stdin.end(); } catch { /* Fall back to SIGTERM. */ }
  }
}
