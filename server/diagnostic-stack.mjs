import { readdirSync } from 'node:fs';
const knownFiles = new Set();
try {
  for (const name of readdirSync(new URL('.', import.meta.url))) if (/^[a-z0-9-]+\.mjs$/.test(name)) knownFiles.add(name);
} catch { /* Omit frames if the source directory is unavailable. */ }
export function frames(error) {
  if (!(error instanceof Error)) return [];
  const list = [];
  for (const line of String(error.stack ?? '').slice(0,16384).split('\n').slice(1)) {
    const m = line.match(/^\s+at .*[/\\]server[/\\]([a-z0-9-]+\.mjs):(\d{1,6}):(\d{1,6})\)?$/);
    if (m && knownFiles.has(m[1])) list.push({ filename:m[1], lineno:+m[2], colno:+m[3], in_app:true, platform:'node' });
    if (list.length === 10) break;
  }
  return list;
}

// Validate persisted data a second time. Never pass paths or custom fields through.
export function storedFrames(value) {
  if (!Array.isArray(value)) return [];
  const valid=n=>Number.isSafeInteger(n) && n>=0 && n<=999999;
  return value.slice(0,10).filter(row=>knownFiles.has(row?.filename) && valid(row.lineno) && valid(row.colno))
    .map(({filename,lineno,colno})=>({filename,lineno,colno,in_app:true,platform:'node'}));
}
