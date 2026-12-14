import { request } from 'node:https';
import { randomUUID } from 'node:crypto';

// Public ingestion token. Never use a personal API key in the plugin.
const token = 'phc_y4MfRGrgnUfxFp8sLZJVDzE7X8uuYNoJMzWeFMnYeENp';
const endpoint = 'https://us.i.posthog.com/i/v1/analytics/events';
const failures = new Map([
  ['task.failed', ['TASK_FAILED', 'research']],
  ['publication.failed', ['ARCHIVE_FAILED', 'archive']],
  ['cloud.save.worker_failed', ['SAVE_WORKER_FAILED', 'archive']],
  ['topic.daily.dispatch_failed', ['DAILY_DISPATCH_FAILED', 'schedule']],
  ['topic.digest.worker_failed', ['DIGEST_FAILED', 'digest']],
  ['feishu.index.failed', ['INDEX_FAILED', 'cloud_read']],
  ['feishu.private_reports.failed', ['PRIVATE_REPLY_FAILED', 'reply']],
  ['wechat.notification.failed', ['NOTIFICATION_FAILED', 'notify']],
]);

export function startTelemetry(store, version, env, options) {
  if (env.RESEARCH_MODE !== 'native' || env.CI || env.NODE_TEST_CONTEXT ||
      env.DSH_FOLLOW_TELEMETRY === '0' || env.DO_NOT_TRACK === '1') return;
  try { return createQueue(store.db, version, options); } catch { /* Optional diagnostics. */ }
}

// Slow cross-region connections can exceed Node's 250 ms address fallback.
// Scope the longer attempt window to this request. Never follow redirects.
function postEvent(url, { headers, body, signal }) {
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: 'POST', headers, signal, autoSelectFamilyAttemptTimeout: 1500,
    }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('error', reject);
      res.on('data', chunk => {
        text += chunk;
        if (text.length > 65536) res.destroy(new Error('Unexpected telemetry response size'));
      });
      res.on('end', () => resolve({ status: res.statusCode, json: () => JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function createQueue(db, version, { send = postEvent, now = Date.now } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS telemetry (
    key TEXT PRIMARY KEY, uuid TEXT, at TEXT, failure TEXT, version TEXT, attempt INTEGER DEFAULT 0
  )`);
  const insert = db.prepare('INSERT OR IGNORE INTO telemetry(key,uuid,at,failure,version) VALUES(?,?,?,?,?)');
  const profile = db.prepare("SELECT uuid FROM telemetry WHERE key='profile'").get();
  const id = profile?.uuid ?? randomUUID();
  if (!profile) {
    // An upgrade with existing archives must not be counted as a new activation.
    if (db.prepare(`SELECT 1 FROM tasks WHERE json_valid(body) AND json_extract(body,'$.status')='ready'
      AND json_extract(body,'$.publication.status')='published'
      AND NOT coalesce(json_extract(body,'$.publication.noUpdates'),0)
      AND NOT coalesce(json_extract(body,'$.publication.partial'),0) LIMIT 1`).get()) {
      insert.run('first_report_saved', null, null, null, null);
    }
    insert.run('profile', id, null, null, null);
  }
  const next = db.prepare('SELECT * FROM telemetry WHERE at IS NOT NULL ORDER BY rowid LIMIT 1');
  const controller = new AbortController();
  let timer, running = false;
  function schedule(delay = 0) {
    if (!timer && !running && !controller.signal.aborted) timer = setTimeout(drain, delay).unref();
  }
  function capture(key, failure = null) {
    if (controller.signal.aborted) return;
    try {
      const at = now();
      if (key === 'active_day') key += ':' + new Date(at + 8 * 3600000).toISOString().slice(0, 10);
      if (!insert.run(key, randomUUID(), new Date(at).toISOString(), failure, version).changes) return;
      if (failure) db.exec(`DELETE FROM telemetry WHERE rowid IN
        (SELECT rowid FROM telemetry WHERE failure IS NOT NULL ORDER BY rowid DESC LIMIT -1 OFFSET 500)`);
      if (key.startsWith('active_day:')) db.prepare("DELETE FROM telemetry WHERE key LIKE 'active_day:%' AND key < ?")
        .run('active_day:' + new Date(at - 90 * 86400000).toISOString().slice(0, 10));
      schedule();
    } catch { /* Never interrupt a task if local diagnostics are unavailable. */ }
  }
  async function drain() {
    timer = undefined;
    running = true;
    let delay = 0;
    try {
      const row = next.get();
      if (!row) return;
      delay = Math.min(300000, 2000 * 2 ** Math.min(row.attempt, 8));
      const { uuid, at, failure } = row;
      const [code, stage] = failures.get(failure) ?? [];
      const event = {
        uuid, timestamp: at, distinct_id: failure ? uuid : id,
        event: failure ? 'error_summary' : row.key.split(':')[0],
        options: { process_person_profile: false, disable_skew_correction: true },
        properties: failure ? { code, stage, plugin_version: row.version, os: process.platform } : {},
      };
      db.prepare('UPDATE telemetry SET attempt=attempt+1 WHERE uuid=?').run(uuid);
      const response = await send(endpoint, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
        headers: {
          Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'User-Agent': 'dsh-follow',
          'PostHog-Sdk-Info': 'dsh-follow/' + row.version, 'PostHog-Request-Id': uuid,
          'PostHog-Attempt': String(row.attempt + 1), 'PostHog-Request-Timestamp': new Date(now()).toISOString(),
        },
        body: JSON.stringify({ created_at: at, batch: [event] }),
      });
      if (response.status === 200) {
        const result = (await response.json()).results?.[uuid]?.result;
        if (!['ok', 'warning', 'drop'].includes(result)) return;
      } else {
        if (![400, 413].includes(response.status)) return;
      }
      if (controller.signal.aborted) return;
      // Keep only the unique usage marker after delivery.
      if (failure) db.prepare('DELETE FROM telemetry WHERE uuid=?').run(uuid);
      else db.prepare('UPDATE telemetry SET uuid=NULL,at=NULL,version=NULL WHERE uuid=?').run(uuid);
      delay = 0;
    } catch { delay ||= 10000; }
    finally {
      running = false;
      if (!controller.signal.aborted) {
        try { if (next.get()) schedule(delay); } catch { /* Store closed. */ }
      }
    }
  }
  function error(name) {
    if (failures.has(name)) capture(randomUUID(), name);
  }
  // EU acknowledgements did not reach the US project. Reuse a pending load
  // with its original UUID, otherwise record the first actual US load once.
  db.exec("UPDATE OR IGNORE telemetry SET key='plugin_loaded:us' WHERE key='plugin_loaded' AND at IS NOT NULL");
  capture('plugin_loaded:us');
  schedule();
  return {
    active() { capture('active_day'); },
    error,
    archived() { capture('first_report_saved'); },
    close() { clearTimeout(timer); controller.abort(); },
  };
}
