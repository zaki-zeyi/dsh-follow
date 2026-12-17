import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { newerVersion } from './release-validation.mjs';

// The release archive also carries a separate README for offline installation.
// Generate npm's description only from the repository README in that archive.
export function npmReadme(dir, sourceVersion, sourceCommit, name) {
  if (newerVersion('0.13.168', sourceVersion)) {
    // Preserve the original template for repacks of immutable older releases.
    return readFileSync(new URL('../packaging/npm/README.md', import.meta.url), 'utf8')
      .replaceAll('{{PACKAGE_NAME}}', name);
  }
  const readme = readFileSync(resolve(dir, 'docs/github-readme.md'), 'utf8');
  assert.ok(readme.includes('## 最新版本 · v' + sourceVersion), 'README version does not match the release');
  assert.match(sourceCommit, /^[0-9a-f]{40}$/);
  const repo = 'zaki-zeyi/dsh-follow';
  function destination(path, image) {
    if (/^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i.test(path)) return path;
    const base = image ? 'https://raw.githubusercontent.com/' + repo : 'https://github.com/' + repo + '/blob';
    return base + '/' + sourceCommit + '/' + path.replace(/^\.?\//, '');
  }

  // DSH renders Markdown images, but treats raw HTML as text. Preserve code
  // examples, external URLs, section fragments and the full release history.
  let fence;
  return readme.split(/\r?\n/).map(line => {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1].startsWith(fence) && !line.slice(marker[0].length).trim()) fence = undefined;
      return line;
    }
    if (fence) return line;
    return line
      .replace(/^\s*<\/?details>\s*$/i, '')
      .replace(/^\s*<summary>(.*?)<\/summary>\s*$/i, '**$1**')
      .replace(/<img\b[^>]*>/gi, tag => {
        const src = tag.match(/\bsrc=["']([^"']+)["']/i)?.[1];
        const alt = tag.match(/\balt=["']([^"']*)["']/i)?.[1] ?? '';
        return src ? '![' + alt + '](' + src + ')' : tag;
      })
      .replace(/(!?)\[([^\]]*)\]\(([^\s)]+)\)/g, (_, image, title, path) =>
        image + '[' + title + '](' + destination(path, image) + ')');
  }).join('\n');
}
