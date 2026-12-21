import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const { url } = JSON.parse(readFileSync(config.endpointFile, 'utf8'));
const endpoint = url + '/api/tasks/' + config.taskId + '/queued-save';
const attempt = randomUUID();
const {requestId,terminalId}=config;
async function receipt(outcome) {
  if (!config.diagnostics) return;
  try {
    // A busy host can take more than 500 ms to handle a loopback receipt.
    // Keep the two signals parallel and bounded, without replaying the save.
    await fetch(endpoint+'/receipt', { method:'POST', signal:AbortSignal.timeout(1500),
      headers:{'Content-Type':'application/json'}, body:JSON.stringify({requestId,terminalId,attempt,outcome}) });
  } catch { /* Best effort. */ }
}
const started=receipt('started');
let outcome='invalid_json';
try {
  const input=JSON.parse(readFileSync(0, 'utf8').replace(/^\uFEFF/, ''));
  outcome='transport_error';
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Submission-Id': attempt },
    body: JSON.stringify({ requestId, terminalId, input }),
  });
  outcome='invalid_response';
  const result = await response.json();
  if (!response.ok) {
    outcome='rejected';
    console.error(result.error ?? '保存提交失败');
    process.exitCode = 1;
  } else {
    if (result?.accepted===true) outcome='acknowledged';
    console.log(JSON.stringify(result));
  }
} finally {
  // Local receipt only. Failure must not turn a successful submission into a retry.
  await Promise.all([started,receipt(outcome)]);
}
