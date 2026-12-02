import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { chromium, expect } from '@playwright/test';
import { npmPackageName } from '../plugin/update-release.mjs';

const [endpoint, version] = process.argv.slice(2);
assert.match(endpoint ?? '', /^http:\/\/127\.0\.0\.1:\d+$/);
assert.match(version ?? '', /^\d+\.\d+\.\d+$/);
const output = resolve('artifacts/native-npm-update', version);
mkdirSync(output, { recursive: true });
function processes() {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'DeepSeek Harness.exe' -and ($_.CommandLine -match '--expose-internals' -or $_.CommandLine -notmatch ' --type') } | Select-Object ProcessId,CreationDate | ConvertTo-Json -Compress"],
  { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0);
  const rows = JSON.parse(result.stdout).sort((a, b) => a.ProcessId - b.ProcessId);
  assert.equal(rows.length, 2, 'One actual desktop and one Host'); return rows;
}
const browser = await chromium.connectOverCDP(endpoint);
try {
  const page = browser.contexts().flatMap(c => c.pages()).find(p => p.url().startsWith('dsh-app://'));
  assert.ok(page); assert.equal(await page.getByRole('dialog').count(), 0, 'Close unrelated dialogs before acceptance');
  const read = path => page.evaluate(async path => {
    const r = await fetch(path, { cache: 'no-store' }); if (!r.ok) throw new Error(`${path}: ${r.status}`);
    const j = await r.json(); delete j.actionToken; return j;
  }, path);
  const data = async url => {
    const companies = (await (await fetch(url + '/api/industry/library')).json()).companies.map(c => c.name).sort();
    const tasks = (await (await fetch(url + '/api/tasks?limit=100')).json()).items;
    assert.ok(Array.isArray(tasks));
    assert.equal(tasks.filter(t => ['running', 'queued'].includes(t.status) || t.publication?.status === 'publishing').length, 0);
    return { companyCount: companies.length, companiesDigest: createHash('sha256').update(JSON.stringify(companies)).digest('hex'),
      taskIds: tasks.map(t => t.id).sort() };
  };
  const before = await read('/industry-research/official-update'), status = await read('/industry-research/status');
  assert.equal(before.packageName, npmPackageName); assert.equal(before.channel, 'registry'); assert.equal(before.eligible, true);
  assert.equal(status.state, 'ready'); assert.equal(status.version, before.installedVersion); assert.notEqual(status.version, version);
  const beforeProcesses = processes(), beforeData = await data(status.url);
  writeFileSync(resolve(output, 'baseline.json'), JSON.stringify({ before, status, beforeProcesses, beforeData }, null, 2));
  const detail = page.locator(`[data-plugin-detail="${npmPackageName}"]`);
  if (!await detail.isVisible()) {
    await page.getByRole('button', { name: '插件', exact: true }).first().click();
    await page.getByRole('button', { name: `查看 ${npmPackageName}`, exact: true }).click();
  }
  await expect(detail).toBeVisible();
  // Verify our independently provided extension can discover the same version.
  const extension = page.getByLabel(/^(行研工作台|信息追踪平台)官方 npm 更新$/);
  await expect(extension).toBeVisible();
  const extensionCheck = extension.getByRole('button', { name: /^(重新检查|检查更新)$/ });
  await expect(extensionCheck).toBeEnabled({ timeout: 45000 }); await extensionCheck.click();
  await expect(extension.getByRole('button', { name: `更新到 ${version}`, exact: true })).toBeEnabled({ timeout: 60000 });
  await extension.screenshot({ path: resolve(output, 'extension-ready.png') });
  const versions = detail.locator('[data-plugin-versions]');
  const recheck = versions.getByRole('button', { name: /^(重新检查|重试)$/ });
  await expect(recheck).toBeEnabled({ timeout: 45000 }); await recheck.click();
  // DSH's own detail button has this explicit aria-label. Our extension button does not.
  const native = detail.locator(`button[aria-label="更新到 ${version}"]`).first();
  await expect(native).toBeEnabled({ timeout: 60000 });
  const extensionLabel = await extension.getAttribute('aria-label');
  assert.equal(await native.evaluate((button, label) => Boolean(button.closest(`[aria-label=${JSON.stringify(label)}]`)), extensionLabel), false);
  await expect(detail.getByText('可更新', { exact: true }).first()).toBeVisible();
  await detail.screenshot({ path: resolve(output, 'before.png') });
  await native.click();
  const dialog = page.getByRole('dialog').filter({ has: page.locator('[data-plugin-update="confirm"]') });
  await expect(dialog).toBeVisible(); await expect(dialog).toContainText(before.installedVersion); await expect(dialog).toContainText(version);
  await dialog.screenshot({ path: resolve(output, 'confirm.png') });
  await dialog.getByRole('button', { name: '更新', exact: true }).click();
  const finished = page.getByRole('dialog').filter({ has: page.locator('[data-plugin-update="done"]') });
  await expect(finished).toBeVisible({ timeout: 600000 });
  const nativeOutcome = await finished.innerText();
  writeFileSync(resolve(output, 'native-outcome.txt'), nativeOutcome);
  await finished.screenshot({ path: resolve(output, 'result.png') });
  await expect(finished).toContainText(`已更新到 ${version}`); await expect(finished).toContainText('新版本已经开始运行');
  await expect.poll(async () => { try { const status = await read('/industry-research/status'); return status.state === 'ready' ? status.version : null; } catch { return null; } },
    { timeout: 90000 }).toBe(version);
  const after = await read('/industry-research/official-update'), running = await read('/industry-research/status');
  assert.equal(after.packageName, npmPackageName); assert.equal(after.channel, 'registry'); assert.equal(after.source, `${npmPackageName}@${version}`);
  assert.equal(after.installedVersion, version); assert.equal(after.runningVersion, version); assert.equal(running.state, 'ready');
  const health = await (await fetch(running.url + '/api/health')).json(); assert.equal(health.ready, true); assert.equal(health.version, version);
  const afterProcesses = processes(), afterData = await data(running.url);
  assert.deepEqual(afterProcesses, beforeProcesses, 'Native update must not restart desktop or Host');
  assert.deepEqual(afterData, beforeData, 'Company list and task identities remain unchanged');
  await finished.getByRole('button', { name: '完成', exact: true }).click();
  await expect(extension).toBeVisible({ timeout: 30000 });
  const result = { entry: 'DSH native npm details button', packageName: npmPackageName, beforeVersion: before.installedVersion,
    installedVersion: after.installedVersion, runningVersion: running.version, source: after.source, nativeOutcome,
    extensionCandidateVerified: version, beforeProcesses, afterProcesses, beforeData, afterData };
  writeFileSync(resolve(output, 'result.json'), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result));
} finally { await browser.close(); }
