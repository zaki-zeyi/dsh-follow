export function documentToken(url, kind) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.port &&
      /(^|\.)(feishu\.cn|larksuite\.com)$/.test(parsed.hostname)) {
      const match = /^\/(docx|docs|wiki)\/([\w-]+)\/?$/.exec(parsed.pathname);
      if (match && (!kind || match[1] === kind)) return match[2];
    }
  } catch {}
}
