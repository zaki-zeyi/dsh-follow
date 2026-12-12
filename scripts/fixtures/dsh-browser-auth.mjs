import assert from 'node:assert/strict';

export function dshLaunchUrl(log) {
  return /dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s]+)/.exec(log)?.[1];
}

export async function dshBrowserCookie(launchUrl) {
  const response = await fetch(launchUrl, { redirect: 'manual', signal: AbortSignal.timeout(5_000) });
  const cookie = response.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ');
  await response.body?.cancel();
  assert.ok(cookie, `DSH did not issue a browser session cookie (HTTP ${response.status})`);
  return cookie;
}
