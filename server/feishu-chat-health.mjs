import { runLark } from './lark-cli.mjs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { privateMessageEvent } from './feishu-application.mjs';

// Match lark-cli's internal/core/workspace.go. These variables select a
// workspace, not a path. A log from a sibling workspace belongs to another bus.
export function larkRuntimeDir(env = process.env, home = homedir()) {
  const base = env.LARKSUITE_CLI_CONFIG_DIR || join(home, '.lark-cli');
  if (env.OPENCLAW_CLI === '1' || env.OPENCLAW_HOME || env.OPENCLAW_STATE_DIR ||
      env.OPENCLAW_CONFIG_PATH || env.OPENCLAW_SERVICE_MARKER || env.OPENCLAW_SERVICE_VERSION ||
      env.OPENCLAW_GATEWAY_PORT || env.OPENCLAW_SHELL) return join(base, 'openclaw');
  if (env.HERMES_HOME || env.HERMES_QUIET === '1' || env.HERMES_EXEC_ASK === '1' ||
      env.HERMES_GATEWAY_TOKEN || env.HERMES_SESSION_KEY) return join(base, 'hermes');
  if (env.LARK_CHANNEL === '1') return join(base, 'lark-channel');
  return base;
}

// The CLI daemon can reconnect its WebSocket without exiting the consumer.
// Read only bounded, timestamped lifecycle markers, never expose raw log lines.
export function connectionMarkers(text, since) {
  const markers = [];
  for (const line of text.split('\n')) {
    const match = /^(\d{4})\/(\d\d)\/(\d\d) (\d\d):(\d\d):(\d\d) \[SDK(?: ERROR)?\] (connected to |disconnected to |receive message failed, err: websocket: close (\d{4}))/.exec(line);
    if (!match) continue;
    const [,year,month,day,hour,minute,second,message,code] = match;
    const at = new Date(+year,+month-1,+day,+hour,+minute,+second).getTime();
    if (at < since || at > Date.now() + 1000) continue;
    markers.push({ at, reason: message.startsWith('connected') ? null : code ? 'ws_' + code : 'disconnected' });
  }
  return markers;
}

export async function probeFeishu(binding, run) {
  const args = binding.selectedArgs(['event', 'status', '--current', '--json'], run.application);
  const { stdout } = await runLark(binding.command, args, { timeout: 5000, signal: run.controller.signal });
  const result = JSON.parse(stdout);
  const bus = result?.apps?.find(app => app.app_id === run.application.appId);
  if (bus?.running === false || result?.apps?.length === 0) return { missing: true };
  if (!bus || !Array.isArray(bus.consumers)) return { unknown: true };
  const subscribed = bus.consumers.some(c => c.pid === run.child.pid && c.event_key === privateMessageEvent);
  if (!subscribed) {
    // CLI shims may report a grandchild PID. Never recycle a healthy wrapped consumer.
    return bus.consumers.some(c => c.event_key === privateMessageEvent) ? { unknown: true } : { missing: true };
  }
  if (!Number.isFinite(bus.uptime_sec)) return { unknown: true };
  const path = join(larkRuntimeDir(), 'events', run.application.appId, 'bus.log');
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat();
    const start = Math.max(0, size - 65536);
    const { buffer, bytesRead } = await file.read(Buffer.alloc(size - start), 0, size - start, start);
    const text = buffer.toString('utf8', 0, bytesRead);
    const since = Math.max(run.checkedThrough ?? run.startedAt - 1000, Date.now() - bus.uptime_sec * 1000 - 2000);
    const all = connectionMarkers(text.slice(start ? text.indexOf('\n') + 1 : 0, text.lastIndexOf('\n') + 1), 0);
    const latest = all.at(-1);
    const markers = all.filter(item => item.at >= since);
    if (!run.checkedThrough && !markers.length && latest && latest.at >= Date.now() - bus.uptime_sec * 1000 - 2000) markers.push(latest);
    return { markers };
  } finally { await file.close(); }
}
