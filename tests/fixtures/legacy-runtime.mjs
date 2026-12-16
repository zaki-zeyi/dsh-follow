// Exercise the two pre-handoff native protocols for upgrade/recovery coverage.
// New tasks in the real host and browser acceptance suites use the default.
import { startRuntime as start } from '../../server/runtime.mjs';
export async function startRuntime(options) {
  const runtime = await start(options);
  runtime.service.nativeSessions.agentHandoff = false;
  return runtime;
}
