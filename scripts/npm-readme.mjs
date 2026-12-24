import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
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
  // Preserve previously published package contents when repacking older releases.
  return packageReadme(readme, sourceCommit, { omitHistory: newerVersion(sourceVersion, '0.13.170') });
}

// DSH renders Markdown, including images, but treats raw HTML as text.
// Resolve links from the source document, even when it lives under docs/.
export function packageReadme(readme, sourceCommit, { directory = '', omitHistory = false } = {}) {
  assert.match(sourceCommit, /^[0-9a-f]{40}$/);
  const repo = 'zaki-zeyi/dsh-follow';
  function destination(path, image) {
    if (/^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i.test(path)) return path;
    const base = image ? 'https://raw.githubusercontent.com/' + repo : 'https://github.com/' + repo + '/blob';
    const target = directory ? posix.join(directory, path) : path.replace(/^\.?\//, '');
    return base + '/' + sourceCommit + '/' + target;
  }

  const lines = [];
  let fence, inHistory = false;
  for (const line of readme.split(/\r?\n/)) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1].startsWith(fence) && !line.slice(marker[0].length).trim()) fence = undefined;
    }
    if (marker || fence) {
      if (!inHistory) lines.push(line);
      continue;
    }
    // Only a peer or parent heading ends the section. Ignore headings in examples.
    if (omitHistory && /^ {0,3}#{1,2}(?:[ \t]|$)/.test(line)) {
      inHistory = /^ {0,3}##[ \t]+(?:历史版本|Release history)(?:[ \t]+#+)?[ \t]*$/.test(line);
    }
    if (inHistory) continue;
    lines.push(line
      .replace(/^<h1 align="center">(.+)<\/h1>$/, '# $1')
      .replace(/^<p align="center">(.+)<\/p>$/, '$1')
      .replace(/<strong>([^<]+)<\/strong>/g, '**$1**')
      .replace(/<a href="([^"]+)">([^<]+)<\/a>/g, '[$2]($1)')
      .replace(/^\s*<\/?details>\s*$/i, '')
      .replace(/^\s*<summary>(.*?)<\/summary>\s*$/i, '**$1**')
      .replace(/<img\b[^>]*>/gi, tag => {
        const src = tag.match(/\bsrc=["']([^"']+)["']/i)?.[1];
        const alt = tag.match(/\balt=["']([^"']*)["']/i)?.[1] ?? '';
        return src ? '![' + alt + '](' + src + ')' : tag;
      })
      .replace(/(!?)\[([^\]]*)\]\(([^\s)]+)\)/g, (_, image, title, path) =>
        image + '[' + title + '](' + destination(path, image) + ')'));
  }
  const text = lines.join('\n');
  return inHistory ? text.trimEnd() + '\n' : text;
}
