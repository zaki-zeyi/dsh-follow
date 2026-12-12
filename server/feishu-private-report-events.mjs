import { spawn } from 'node:child_process';
import { larkLaunch } from './lark-launch.mjs';

const eventKey = 'im.message.receive_v1';
const readyLine = `[event] ready event_key=${eventKey}`;
const appIdPattern = /^cli_[A-Za-z0-9]{5,100}$/;
const profilePattern = /^[A-Za-z0-9_-]{1,80}$/;
const ownerPattern = /^ou_[A-Za-z0-9_-]{1,120}$/;
const gracefulExitMs = 1000;
const valid = (value, pattern) => typeof value === 'string' && pattern.test(value);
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
  #appId;
  #onEvent;
  #spawnChild;
  #intervalMs;
  #started = false;
  #closed = false;
  #timer;
  #current;
  #onStatus;
  #lastStatus;

  constructor(binding, appId, onEvent, { spawnChild = spawn, intervalMs = 15000, onStatus } = {}) {
    this.#binding = binding;
    this.#appId = valid(appId, appIdPattern) ? appId : null;
    this.#onEvent = onEvent;
    this.#spawnChild = spawnChild;
    this.#intervalMs = intervalMs;
    this.#onStatus = onStatus;
  }

  #status(status) {
    if (this.#closed || status === this.#lastStatus) return;
    this.#lastStatus = status;
    this.#onStatus?.(status);
  }

  start() {
    if (this.#started || this.#closed || !this.#appId) return;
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
      const { mode, appId, profile, ownerOpenId } = this.#binding.applicationSnapshot() ?? {};
      if (mode === 'custom' && appId === this.#appId && valid(profile, profilePattern) && valid(ownerOpenId, ownerPattern)) {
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
    if (run) {
      if (!sameBinding(run.application, selected)) this.#stop(run);
    } else if (selected) {
      this.#launch(Object.freeze(selected));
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
    } catch { this.#status('connection_failed'); return; }
    const run = { child, application, ready: false, stopping: false };
    run.done = new Promise(resolve => { run.resolve = resolve; });
    this.#current = run;

    const finish = () => {
      if (this.#current !== run) return;
      this.#current = undefined;
      if (!run.stopping) this.#status('connection_failed');
      clearTimeout(run.killTimer);
      run.detachStdout();
      run.detachStderr();
      run.resolve();
      // Give failed launches and exited listeners a full interval before trying again.
      clearTimeout(this.#timer);
      this.#timer = undefined;
      this.#schedule();
    };
    child.once('exit', finish);
    child.once('close', finish); // Also emitted for asynchronous spawn failures.
    child.on('error', () => {
      if (child.pid == null && !run.stopping) finish();
      else this.#stop(run);
    });
    for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe.on('error', () => this.#stop(run));

    run.detachStdout = consumeLines(child.stdout, 64 * 1024, () => run.ready && !run.stopping, line => {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (!event || typeof event !== 'object' || Array.isArray(event) || event.type !== eventKey || !this.#isCurrent(run)) return;
      try { Promise.resolve(this.#onEvent(event, application)).catch(() => {}); }
      catch { /* Never log event contents or callback errors. */ }
    });
    run.detachStderr = consumeLines(child.stderr, 4096, () => !run.ready && !run.stopping, line => {
      if (line === readyLine && this.#isCurrent(run)) {
        run.ready = true;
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
    run.stopping = true; // Fence both streams before requesting shutdown.
    run.killTimer = setTimeout(() => {
      try { run.child.kill('SIGTERM'); } catch { /* Never replace a child that has not exited. */ }
    }, gracefulExitMs);
    try { run.child.stdin.end(); } catch { /* Fall back to SIGTERM. */ }
  }
}
