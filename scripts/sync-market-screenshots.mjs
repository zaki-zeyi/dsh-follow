import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Each product table in the README occupies one of the market's eight slots.
// Keep the contact QR codes and historical screenshots out of the gallery.
export function gallery(readme) {
  const entries = [];
  for (const block of readme.split(/^## 历史版本\s*$/m)[0].split(/\r?\n\r?\n/)) {
    const paths = Array.from(block.matchAll(/<img [^>]*src="(assets\/market\/[\w-]+\.png)"/g), m => m[1]);
    if (!paths.length) continue;
    assert.match(block, /^\| :---: \|/m, '产品截图需要放在 README 表格中');
    const images = paths.map(path => readFileSync(path));
    const sideBySide = block.includes('| :---: | :---: |');
    let path = paths[0];
    if (paths.length > 1) {
      const hash = createHash('sha256').update(sideBySide ? 'row' : 'column');
      for (const image of images) hash.update(image);
      path = path.replace('.png', '-group-' + hash.digest('hex').slice(0, 10) + '.png');
    }
    entries.push({ path, images, sideBySide });
  }
  assert.ok(entries.length > 0 && entries.length <= 8, '插件市场支持 1 到 8 张展示图');
  return entries;
}

async function sync() {
  const entries = gallery(readFileSync('README.md', 'utf8'));
  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 2000, height: 2000 } });
    for (const { path, images, sideBySide } of entries) {
      if (images.length === 1) continue;
      await page.setContent('<style>body{margin:0}main{display:inline-flex;align-items:center;' +
        'padding:24px;gap:20px;background:#f1f5fb;flex-direction:' + (sideBySide ? 'row' : 'column') +
        '}img{border:2px solid #c0cee2;border-radius:12px;' +
        (sideBySide ? 'height:714px' : 'max-width:1900px') + '}</style><main>' +
        images.map(bytes => '<img src="data:image/png;base64,' + bytes.toString('base64') + '">').join('') + '</main>');
      await page.locator('main').screenshot({ path });
    }
    writeFileSync('screenshots.json', JSON.stringify(entries.map(entry => entry.path), null, 2) + '\n');
  } finally {
    await browser.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await sync();
