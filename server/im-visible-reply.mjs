// Only hosts without native IM tools use the legacy text envelope.
const control = /["']action["']\s*:\s*["'](?:workbench|read_daily|request_retry|confirm_retry|reply)["']/;

export function imCommand(text) {
  const body = text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1');
  if (!control.test(body)) return;
  try {
    const parsed = JSON.parse(body);
    if (parsed?.action === 'reply' && typeof parsed.text === 'string' && control.test(parsed.text)) return null;
    return parsed?.action ? body : null;
  } catch { return null; }
}
