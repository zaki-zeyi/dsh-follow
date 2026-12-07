import { fileURLToPath } from 'node:url';

// This local image encodes plain text (no URL, account, token, or device code).
export const qrImage = fileURLToPath(new URL('./inert-first-run-qr.png', import.meta.url));
export const unbound = { bound: false, authenticated: false, available: true, applicationConfigured: false };
export const bound = { bound: true, authenticated: true, available: true, applicationConfigured: true, appId: 'cli_first_run', userName: '测试账号' };
export const registration = { status: 'awaiting_scan', flowId: '11111111-2222-4333-8444-555555555555', authorizationUrl: 'https://example.invalid/registration' };
export const personal = { bound: false, rebind: false, appId: bound.appId, flowId: '22222222-3333-4444-8555-666666666666', authorizationUrl: 'https://example.invalid/personal' };

export async function firstRunFixture(page, now = Date.now) {
  const flow = { identity: unbound, registration: { status: 'idle' }, writes: [] };
  await page.route('**/api/feishu-registration**', async route => {
    if (new URL(route.request().url()).pathname.includes('/qr/')) return route.fulfill({ contentType: 'image/png', path: qrImage });
    if (route.request().method() === 'POST') {
      flow.writes.push(['registration', route.request().postDataJSON()]);
      flow.registration = { ...registration, expiresAt: new Date(now() + 600000).toISOString() };
    }
    return route.fulfill({ json: flow.registration });
  });
  await page.route('**/api/feishu-binding**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.includes('/qr/')) return route.fulfill({ contentType: 'image/png', path: qrImage });
    if (route.request().method() === 'POST') {
      const complete = path.endsWith('/complete');
      flow.writes.push([complete ? 'complete' : 'personal', route.request().postDataJSON()]);
      if (complete) flow.identity = bound;
      return route.fulfill({ json: complete ? bound : { ...personal, expiresAt: new Date(now() + 600000).toISOString() } });
    }
    return route.fulfill({ json: flow.identity });
  });
  return flow;
}
