import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { createApp } from '../server/app.mjs';
import { Store } from '../server/store.mjs';
import { startTelemetry } from '../server/telemetry.mjs';

const env = { RESEARCH_MODE: 'native' };
function setup(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const sent = [];
  let time = Date.parse('2026-12-14T15:59:59Z');
  function start(result = 'ok') {
    store.telemetry?.close();
    store.telemetry = startTelemetry(store, '1.2.3', env, {
      now: () => time,
      async send(url, { headers, body }) {
        const [event] = JSON.parse(body).batch;
        sent.push({ url, headers, event });
        if (result === 'offline') throw Error('offline');
        return { status: 200, json: async () => ({ results: { [event.uuid]: { result } } }) };
      },
    });
    return store.telemetry;
  }
  async function until(n) {
    for (let i = 0; i < 200 && sent.length < n; i++) await wait(10);
    assert.equal(sent.length, n);
  }
  return { store, start, sent, until, midnight() { time += 1000; } };
}
const task = { id: 'private-id', createdAt: '2026-12-14', status: 'ready', publication: { status: 'published' }, prompt: 'private-prompt' };

test('usage survives reload with Beijing midnight rollover and one full archive', async t => {
  const { store, sent, start, until, midnight } = setup(t);
  const q = start();
  q.active(); q.active();
  store.save({ ...task, publication: { ...task.publication, partial: true } });
  store.save({ ...task, publication: { ...task.publication, noUpdates: true } });
  await until(2);
  assert.equal(store.db.prepare("SELECT key FROM telemetry WHERE key='first_report_saved'").get(), undefined);
  midnight();
  q.active();
  store.save({ ...task });
  await until(4);
  start().active();
  store.save({ ...task });
  await wait(30);
  assert.deepEqual(sent.map(x => x.event.event), ['plugin_loaded', 'active_day', 'active_day', 'first_report_saved']);
  assert.equal(new Set(sent.map(x => x.event.distinct_id)).size, 1);
  assert.doesNotMatch(JSON.stringify(sent), /private-/);
});

test('existing archives, failed transitions and allowlisted diagnostic fields', async t => {
  const { store, start, sent, until } = setup(t);
  store.save({ ...task });
  start();
  store.save({ ...task });
  const failed = { ...task, publication: { status: 'failed', error: 'private-stack' } };
  store.save(failed); store.save(failed);
  store.runtimeLog('unlisted.failed', { code: 'private-code' }, 'error');
  store.runtimeLog('cloud.save.worker_failed', { code: 'private-code', taskId: task.id }, 'error');
  await until(3);
  assert.deepEqual(sent.map(x => x.event.event), ['plugin_loaded', 'error_summary', 'error_summary']);
  assert.deepEqual(sent[1].event.properties, { code: 'ARCHIVE_FAILED', stage: 'archive', plugin_version: '1.2.3', os: process.platform });
  assert.equal(new Set(sent.map(x => x.event.distinct_id)).size, 3);
  assert.doesNotMatch(JSON.stringify(sent), /private-/);
});

test('offline and per-event retries reuse timestamp, identity and request ID', async t => {
  const { start, sent, until, midnight } = setup(t);
  start('offline');
  await until(1);
  midnight();
  start('retry');
  await until(2);
  start();
  await until(3);
  for (const [i, item] of sent.entries()) {
    assert.equal(item.url, 'https://us.i.posthog.com/i/v1/analytics/events');
    assert.equal(item.headers['PostHog-Attempt'], String(i + 1));
    assert.equal(item.headers['PostHog-Request-Id'], sent[0].event.uuid);
    assert.deepEqual(item.event, sent[0].event);
  }
});

test('polling, scheduled triggers and rejected requests do not count as manual use', async t => {
  const { store, start, sent, until } = setup(t);
  start();
  const server = createApp({ store, briefingSchedules: { trigger: () => ({}) }, createAuthorized: body => {
    if (!body.ok) throw Error('reject');
    return {};
  } }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(resolve => server.once('listening', resolve));
  const call = async (path, body) => (await fetch('http://127.0.0.1:' + server.address().port + '/api/' + path,
    body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status;
  assert.equal(await call('health'), 200);
  assert.equal(await call('briefings/trigger/daily', {}), 202);
  assert.equal(await call('tasks', {}), 500);
  await until(1);
  assert.equal(store.db.prepare("SELECT key FROM telemetry WHERE key LIKE 'active_day:%'").get(), undefined);
  assert.equal(await call('tasks', { ok: true }), 202);
  await until(2);
  assert.equal(sent[1].event.event, 'active_day');
});

test('disabled modes and unavailable storage fail open', t => {
  const { store } = setup(t);
  for (const override of [{ CI: 'true' }, { NODE_TEST_CONTEXT: 'child' }, { RESEARCH_MODE: 'demo' }, { DO_NOT_TRACK: '1' }, { DSH_FOLLOW_TELEMETRY: '0' }]) {
    assert.equal(startTelemetry(store, '1', { ...env, ...override }), undefined);
  }
  assert.equal(startTelemetry({}, '1', env), undefined);
});

test('US migration records one load for an existing profile without replaying past activations', async t => {
  const { store, start, sent, until } = setup(t);
  start();
  await until(1);
  store.db.exec("UPDATE telemetry SET key='plugin_loaded' WHERE key='plugin_loaded:us'");
  start();
  await until(2);
  start();
  assert.equal(sent[1].event.event, 'plugin_loaded');
  assert.equal(sent[1].event.distinct_id, sent[0].event.distinct_id);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM telemetry WHERE at IS NOT NULL').get().n, 0);
});

test('US migration preserves an unsent legacy load without adding a second load', async t => {
  const { store, start, sent, until } = setup(t);
  start('offline');
  await until(1);
  store.db.exec("UPDATE telemetry SET key='plugin_loaded' WHERE key='plugin_loaded:us'");
  start();
  await until(2);
  assert.deepEqual(sent[1].event, sent[0].event);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM telemetry WHERE at IS NOT NULL').get().n, 0);
});
