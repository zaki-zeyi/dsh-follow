import { test, expect } from '@playwright/test';
import { createServer } from 'node:http';

const workbench = 'http://127.0.0.1:3099';

test('only the DSH parent can set the badge, and its click requests this version detail', async ({ page }) => {
  const server = createServer((_request, response) => response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`
    <script>
      window.opens = [];
      window.offer = version => document.querySelector('iframe').contentWindow.postMessage({type:'industry-research:registry-version', version}, '${workbench}');
      window.addEventListener('message', event => {
        if (event.origin !== '${workbench}' || event.source !== document.querySelector('iframe').contentWindow) return;
        if (event.data?.type === 'industry-research:registry-version-request') window.offer('0.13.62');
        if (event.data?.type === 'industry-research:open-update-details') window.opens.push([event.data, navigator.userActivation.isActive]);
      });
    </script>
    <iframe title="资讯追踪平台" style="width:100%;height:850px" src="${workbench}/?embed=dsh&amp;hostOrigin=${host}"></iframe>`));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const host = `http://127.0.0.1:${server.address().port}`;
  try {
    await page.goto(host);
    const frame = page.frameLocator('iframe');
    const badge = frame.getByRole('button', { name: '有新版本 v0.13.62，查看插件详情' });
    const brandThenBadge = frame.locator('.industry-sidebar > .industry-brand + .industry-registry-notice');
    await expect(brandThenBadge.getByText('有新版本 v0.13.62')).toBeVisible();
    await expect(brandThenBadge.locator('button > .industry-registry-dot:first-child')).toBeVisible();
    await expect(brandThenBadge.locator('button > .industry-registry-arrow:last-child')).toBeVisible();
    await expect(frame.locator('.industry-registry-notice + .industry-star-link')).toBeVisible();
    await badge.focus();
    await badge.press('Enter');
    await expect.poll(() => page.evaluate(() => window.opens)).toEqual([[{ type: 'industry-research:open-update-details', version: '0.13.62' }, true]]);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(badge).toBeVisible();
    expect(await badge.evaluate(node => node.getBoundingClientRect().right)).toBeLessThan(390);
    // A scripted click does not generate a navigation request.
    await badge.evaluate(node => node.click());
    const iframe = page.frames().find(item => item.url().startsWith(workbench));
    await iframe.evaluate(({ host }) => {
      const data = { type: 'industry-research:registry-version', version: '9.9.9' };
      window.dispatchEvent(new MessageEvent('message', { origin: host, source: window, data }));
      window.dispatchEvent(new MessageEvent('message', { origin: 'http://localhost:4444', source: window.parent, data }));
    }, { host });
    await expect(badge).toBeVisible();
    expect(await page.evaluate(() => window.opens.length)).toBe(1);
    await page.evaluate(() => window.offer('invalid'));
    await expect(frame.locator('.industry-registry-notice')).toHaveCount(0);
    await page.evaluate(() => window.offer('0.13.62'));
    await expect(badge).toBeVisible();
    await page.evaluate(() => window.offer(null));
    await expect(frame.locator('.industry-registry-notice')).toHaveCount(0);
  } finally { await page.goto('about:blank'); await new Promise(resolve => server.close(resolve)); }
});

test('the standalone workbench does not offer host updates', async ({ page }) => {
  await page.goto('/?embed=dsh&hostOrigin=http://127.0.0.1:3099');
  await expect(page.locator('.industry-brand')).toBeVisible();
  await page.evaluate(() => window.postMessage({ type: 'industry-research:registry-version', version: '0.13.62' }, location.origin));
  await expect(page.locator('.industry-registry-notice')).toHaveCount(0);
});
