// Keep internal actions out of both live deltas and the durable assistant event.
// Never run partial output, including a syntactically valid prefix on a failed stream.
const invalid = '未能识别工作台操作，请补充具体要求后重试。';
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

export async function* visibleReplyStream(stream, resolve, signal) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    signal?.throwIfAborted();
    size += chunk.text?.length ?? chunk.block?.text?.length ?? 0;
    if (size > 1_000_000 || chunks.length >= 50000) throw new Error('IM response limit exceeded');
    chunks.push(chunk);
  }
  signal?.throwIfAborted();
  const end = chunks.find(c => c.type === 'finish');
  const text = chunks.filter(c => c.type === 'block-end' && c.block.type === 'text').map(c => c.block.text).join('').trim();
  const deltas = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('');
  const command = imCommand(text);
  if (command === undefined && !control.test(deltas)) {
    yield* chunks;
    return;
  }
  const complete = end?.reason.kind === 'stop' && !chunks.some(c => c.type === 'tool-call-delta' || c.blockType === 'tool-call');
  const reply = complete && command && resolve ? await resolve(command, signal) : undefined;
  signal?.throwIfAborted();
  const visible = (reply || invalid).replace(/(确认码\s*|确认\s+)\d{6}/g, '$1（请查看原私聊）');
  yield { type: 'block-start', blockType: 'text', index: 0 };
  yield { type: 'text-delta', index: 0, text: visible };
  yield { type: 'block-end', index: 0, block: { type: 'text', text: visible } };
  for (const chunk of chunks) if (chunk.type === 'usage') yield chunk;
  // The adapter replay state describes the hidden source blocks, not the reply.
  if (end) yield { type: 'finish', reason: end.reason };
}
