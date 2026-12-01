import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspectNpmPublication, waitForNpmPublication } from '../scripts/npm-publication.mjs';
const artifact = { name: '@advance-lion/dsh-industry-research', version: '1.2.3', integrity: 'sha512-verified' };
const visible = () => new Response(JSON.stringify({ ...artifact, dist: { integrity: artifact.integrity } }));

test('accepted npm publication waits through processing and verifies the exact artifact', async () => {
  const statuses = [404, 202, 404, 200], delays = [];
  await waitForNpmPublication(artifact, { request: async (url, options) => {
    assert.equal(url, 'https://registry.npmjs.org/%40advance-lion%2Fdsh-industry-research/1.2.3');
    assert.equal(options.cache, 'no-store');
    const status = statuses.shift(); return status === 200 ? visible() : new Response(null, { status });
  }, sleep: async ms => delays.push(ms) });
  assert.deepEqual(delays, [10000, 10000, 10000]); assert.equal(statuses.length, 0);
});
test('registry transient errors are retried after acceptance', async () => {
  const states = [new TypeError('fetch failed'), 429, 503, 200];
  await waitForNpmPublication(artifact, { request: async () => {
    const state = states.shift(); if (state instanceof Error) throw state;
    return state === 200 ? visible() : new Response(null, { status: state });
  }, sleep: async () => {} });
  assert.equal(states.length, 0);
  await assert.rejects(inspectNpmPublication(artifact, { request: async () => new Response(null, { status: 503 }) }), /503/);
});
test('mismatched published bytes and authentication errors fail immediately', async () => {
  for (const response of [new Response(JSON.stringify({ ...artifact, dist: { integrity: 'sha512-other' } })), new Response(null, { status: 403 })]) {
    let reads = 0;
    await assert.rejects(waitForNpmPublication(artifact, { request: async () => { reads++; return response; },
      sleep: async () => assert.fail('Should not retry invalid publication') }));
    assert.equal(reads, 1);
  }
});
test('processing timeout reports pending publication instead of uploading again', async () => {
  let reads = 0;
  await assert.rejects(waitForNpmPublication(artifact, { attempts: 3, request: async () => { reads++; return new Response(null, { status: 404 }); },
    sleep: async () => {} }), /still pending/);
  assert.equal(reads, 3);
  assert.equal(await inspectNpmPublication(artifact, { request: async () => visible() }), true);
});
