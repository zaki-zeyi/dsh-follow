import { diagnostics, validRepairId } from './diagnostics.mjs';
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

// Some test harnesses pass a reduced runtime env. Never let it hide process
// opt-outs from the real transport. Isolated tests inject an in-memory sender.
function disabled(env) {
  return env.CI || env.NODE_TEST_CONTEXT || ['development','test'].includes(env.NODE_ENV) ||
    env.DSH_FOLLOW_TELEMETRY === '0' || env.DO_NOT_TRACK === '1' ||
    env.DSH_MODEL_ACCEPTANCE_KEY || env.DSH_NATIVE_ACCEPTANCE_KEY || env.NATIVE_ACCEPTANCE_CLOUD_DIR ||
    env.MODEL_FAILURE_CLOUD_CONFIG || env.DSH_NATIVE_WECHAT_FIXTURE;
}
export function startTelemetry(store, version, env, options) {
  if (env.RESEARCH_MODE !== 'native' || disabled(env) ||
      (typeof options?.send !== 'function' && disabled(process.env))) return;
  try { return createQueue(store.db, version, { dshVersion:env.DSH_VERSION, ...options }); } catch { /* Optional diagnostics. */ }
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

// Drop the whole field/list entry on common secret and contact patterns.
function sharedText(value) {
  const text=value.normalize('NFKC').trim();
  return /https?:|www\.|@|(?:\d[\s()-]*){10}|(?:password|secret|token|api[ _-]?key|bearer|authorization|密码|密钥|口令|验证码)|(?:sk-|phc_|gh[pousr]_|github_pat_|-----BEGIN )|(?:[a-z]:\\|\/(?:Users|home|private|var)\/)/i.test(text)
    ? '[redacted]' : value.trim();
}

function createQueue(db, version, { send = postEvent, now = Date.now, dshVersion, deferred = false } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS telemetry (
    key TEXT PRIMARY KEY, uuid TEXT, at TEXT, failure TEXT, version TEXT, attempt INTEGER DEFAULT 0
  )`);
  const insert = db.prepare('INSERT OR IGNORE INTO telemetry(key,uuid,at,failure,version) VALUES(?,?,?,?,?)');
  const profile = db.prepare("SELECT uuid,version FROM telemetry WHERE key='profile'").get();
  const id = profile?.uuid ?? randomUUID();
  if (!profile) {
    // An upgrade with existing archives must not be counted as a new activation.
    if (db.prepare(`SELECT 1 FROM tasks WHERE json_valid(body) AND json_extract(body,'$.status')='ready'
      AND json_extract(body,'$.publication.status')='published'
      AND NOT coalesce(json_extract(body,'$.publication.noUpdates'),0) LIMIT 1`).get()) {
      insert.run('first_report_saved', null, null, null, null);
    }
    insert.run('profile', id, null, null, null);
  }
  const cols = db.prepare('PRAGMA table_info(telemetry)').all();
  if (!cols.some(c=>c.name==='data')) db.exec('ALTER TABLE telemetry ADD COLUMN data TEXT');
  if (!cols.some(c=>c.name==='due')) db.exec('ALTER TABLE telemetry ADD COLUMN due INTEGER DEFAULT 0');
  db.exec('CREATE INDEX IF NOT EXISTS telemetry_due ON telemetry(due) WHERE at IS NOT NULL');
  const next = db.prepare("SELECT * FROM telemetry WHERE at IS NOT NULL AND due<=? ORDER BY due,rowid LIMIT 1");
  const controller = new AbortController();
  let timer, running = false, pauseUntil = 0;
  function schedule(delay = 0) {
    if (running || controller.signal.aborted) return;
    clearTimeout(timer);
    timer = setTimeout(drain,Math.max(delay,pauseUntil-now())).unref();
  }
  const single = new Set(['plugin_loaded:us','active_day','service_day','first_report_saved']);
  function emit(event, data={}, {aggregate, due=0}={}) {
    if (controller.signal.aborted) return;
    try {
      const at=now(), uuid=randomUUID();
      let key=single.has(event) ? event : event+':'+(aggregate ?? uuid);
      if (event==='active_day'||event==='service_day') key+=':'+new Date(at+28800000).toISOString().slice(0,10);
      if (aggregate && db.prepare(`UPDATE telemetry SET data=json_set(data,'$.occurrences',json_extract(data,'$.occurrences')+1,
          '$.retry_count',max(coalesce(json_extract(data,'$.retry_count'),0),?))
        WHERE key=? AND attempt=0`).run(data.retry_count ?? 0,key).changes) return;
      const result=db.prepare('INSERT OR IGNORE INTO telemetry(key,uuid,at,version,data,due) VALUES(?,?,?,?,?,?)')
        .run(key,uuid,new Date(at).toISOString(),version,JSON.stringify(data),due);
      if (result.changes) { schedule(); return uuid; }
    } catch { /* Optional metrics. */ }
  }
  const diag=diagnostics(db,{now,emit,version,dshVersion,previousVersion:profile?.version});
  function prune() {
    const cutoff=new Date(now()-7*86400000).toISOString();
    db.prepare(`UPDATE telemetry SET at=NULL,uuid=NULL,data=NULL WHERE at<? AND key IN ('plugin_loaded:us','first_report_saved')`).run(cutoff);
    db.prepare(`DELETE FROM telemetry WHERE at<? OR (at IS NULL AND
      (key LIKE 'active_day:%' OR key LIKE 'service_day:%') AND substr(key,-10)<?)`).run(cutoff,cutoff.slice(0,10));
    diag.prune();
  }
  prune();
  const cleanup=setInterval(()=>{ try { prune(); } catch {} },3600000).unref();
  function transmit(event,eventVersion,attempt) {
    const {uuid,timestamp:at}=event;
    return send(endpoint, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
      headers: {
        Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'User-Agent': 'dsh-follow',
        'PostHog-Sdk-Info': 'dsh-follow/' + eventVersion, 'PostHog-Request-Id': uuid,
        'PostHog-Attempt': String(attempt), 'PostHog-Request-Timestamp': new Date(now()).toISOString(),
      },
      body: JSON.stringify({ created_at: at, batch: [event] }),
    });
  }
  async function drain(priority) {
    timer = undefined;
    running = true;
    let delay = 0;
    try {
      const row = priority ? db.prepare("SELECT * FROM telemetry WHERE uuid=? AND key LIKE 'service_result:%' AND at IS NOT NULL").get(priority) : next.get(now());
      if (!row) return;
      if (Date.parse(row.at)<now()-7*86400000) { prune(); return; }
      delay = Math.min(300000, 2000 * 2 ** Math.min(row.attempt, 8));
      const { uuid, at, failure } = row;
      const [code, stage] = failures.get(failure) ?? [];
      const event = {
        uuid, timestamp: at, distinct_id: id,
        event: failure ? 'error_summary' : row.key.split(':')[0],
        options: { process_person_profile: false, disable_skew_correction: true },
        properties: failure ? {code,stage,plugin_version:row.version,os:process.platform,occurrences:1} : JSON.parse(row.data ?? '{}'),
      };
      db.prepare('UPDATE telemetry SET attempt=attempt+1 WHERE uuid=?').run(uuid);
      const response = await transmit(event,row.version,row.attempt+1);
      if (response.status === 200) {
        const result = (await response.json()).results?.[uuid]?.result;
        if (!['ok', 'warning', 'drop'].includes(result)) return;
      } else {
        if (![400, 413].includes(response.status)) return;
      }
      if (controller.signal.aborted) return;
      // Keep only the unique usage marker after delivery.
      if (failure || !single.has(event.event) && row.key!=='plugin_loaded:us') db.prepare('DELETE FROM telemetry WHERE uuid=?').run(uuid);
      else db.prepare('UPDATE telemetry SET uuid=NULL,at=NULL,version=NULL,data=NULL WHERE uuid=?').run(uuid);
      delay = 0;
    } catch { delay ||= 10000; }
    finally {
      running = false;
      if (!controller.signal.aborted) {
        try {
          const due=db.prepare('SELECT min(due) AS due FROM telemetry WHERE at IS NOT NULL').get().due;
          if (delay) pauseUntil=now()+delay;
          if (due!=null) schedule(Math.max(0,due-now()));
        } catch { /* Store closed. */ }
      }
    }
  }
  function loaded() {
    try {
      db.exec("UPDATE OR IGNORE telemetry SET key='plugin_loaded:us' WHERE key='plugin_loaded' AND at IS NOT NULL");
      const old=db.prepare("SELECT version FROM telemetry WHERE key='profile'").get()?.version ??
        (profile && db.prepare(`SELECT json_extract(details,'$.pluginVersion') AS v FROM runtime_logs
          WHERE event='runtime.started' AND json_valid(details) AND json_extract(details,'$.pluginVersion')<>?
          ORDER BY seq DESC LIMIT 1`).get(version)?.v);
      emit('plugin_loaded:us',{...diag.env,setup_tracked:true});
      if (old && old!==version && /^\d+\.\d+\.\d+$/.test(old)) emit('plugin_updated',{...diag.env, previous_version:old});
      db.prepare("UPDATE telemetry SET version=? WHERE key='profile'").run(version);
      schedule();
    } catch { /* Optional metrics. */ }
  }
  if (!deferred) loaded();
  return {
    ...diag, loaded,
    // Give the failure metric one bounded opportunity before closing SQLite.
    // The same UUID stays queued on interruption. Never wait for a busy sender.
    async flushStartup(uuid) {
      if (!uuid || running || controller.signal.aborted || pauseUntil>now()) return;
      clearTimeout(timer);
      let deadline;
      try {
        await Promise.race([drain(uuid),new Promise(done=>{deadline=setTimeout(done,650);})]);
      } finally { clearTimeout(deadline); }
    },
    // Never persist free text in the retry queue or link it to the usage profile.
    async shareResearch(kind,input) {
      if (controller.signal.aborted || !['topic','company'].includes(kind)) return;
      try {
        const properties = {
          tracking_type:kind, research_version:version, consent_version:'v2',
          ...(kind==='topic' ? {research_direction:sharedText(input.question)} : {
            companies:input.companies.map(sharedText), dimensions:input.dimensions.map(sharedText),
          }),
          sources:input.sources.map(sharedText), requirements:sharedText(input.requirements),
          $geoip_disable:true,
        };
        const uuid=randomUUID();
        await transmit({
          uuid, timestamp:new Date(now()).toISOString(), distinct_id:uuid,
          event:'tracking_request_shared', properties,
          options:{process_person_profile:false,disable_skew_correction:true},
        },version,1);
      } catch { /* Best effort only. Do not log the payload or block research. */ }
    },
    repair({area,error_code,outcome,root_cause,repair_action,repair_id,route,toolCalls,started,firstReply,elapsed,stopReason}) {
      const duration=value=>Number.isSafeInteger(value) && value>=0 && value<=86400000 ? value : undefined;
      emit('workbench_repair', {...diag.env, area,error_code,outcome,root_cause,repair_action,
        repair_id:validRepairId(repair_id) ? repair_id : undefined,
        repair_route:['assistant','report','save'].includes(route) ? route : undefined,
        tool_calls:Number.isSafeInteger(toolCalls) && toolCalls>=0 ? Math.min(toolCalls,10000) : undefined,
        queue_ms:duration(started), first_reply_ms:duration(firstReply), elapsed_ms:duration(elapsed),
        stop_reason:['cancelled','canceled','aborted','superseded','error','timeout','queue_timeout','turn_timeout','plugin_shutdown']
          .includes(stopReason) ? stopReason : undefined});
    },
    active(module,trigger='manual') { emit('active_day',diag.env); if (module) diag.feature(module,trigger); },
    close() { clearTimeout(timer); clearInterval(cleanup); controller.abort(); },
  };
}
