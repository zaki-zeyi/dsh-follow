import assert from 'node:assert/strict';
import { setTimeout } from 'node:timers/promises';

export async function inspectNpmPublication(artifact, { request = fetch } = {}) {
  const url = `https://registry.npmjs.org/${encodeURIComponent(artifact.name)}/${artifact.version}`;
  let response;
  try {
    response = await request(url, { cache: 'no-store', signal: AbortSignal.timeout(30000) });
  } catch (error) {
    if (error.name === 'TimeoutError' || error instanceof TypeError) throw Object.assign(new Error('npm registry request temporarily unavailable', { cause: error }), { retryable: true });
    throw error;
  }
  if ([202, 404].includes(response.status)) return false;
  if (response.status === 429 || response.status >= 500) throw Object.assign(new Error(`npm registry HTTP ${response.status}`), { retryable: true });
  assert.ok(response.ok, `npm registry HTTP ${response.status}`);
  const value = await response.json();
  assert.equal(value.name, artifact.name);
  assert.equal(value.version, artifact.version);
  assert.equal(value.dist?.integrity, artifact.integrity, 'Published npm version differs from the verified CI artifact');
  return true;
}

// npm can accept a publication with HTTP 202 while its asynchronous checks run.
// Never repeat the upload in this wait loop; only poll and verify the exact version.
export async function waitForNpmPublication(artifact, { request = fetch, attempts = 60, intervalMs = 10000,
  sleep = setTimeout, pending = () => {} } = {}) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try { if (await inspectNpmPublication(artifact, { request })) return; }
    catch (error) { if (!error.retryable) throw error; }
    pending(attempt + 1);
    if (attempt + 1 < attempts) await sleep(intervalMs);
  }
  throw new Error(`npm accepted ${artifact.name}@${artifact.version}, but its verified public version is still pending; check registry processing before rerunning`);
}
