import { readFileSync } from 'node:fs';

try {
  const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  const { url } = JSON.parse(readFileSync(config.endpointFile, 'utf8'));
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new Error();
  const response = await fetch(`${url}/api/tasks/${config.taskId}/feishu-read`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId: config.requestId, terminalId: config.terminalId, url: process.argv[3] }),
  });
  const result = await response.json();
  if (!response.ok || typeof result.content !== 'string') throw new Error();
  process.stdout.write(result.content + '\n');
} catch {
  console.error('读取失败：请确认该链接属于当前工作台任务，并核对原飞书授权。');
  process.exitCode = 1;
}
