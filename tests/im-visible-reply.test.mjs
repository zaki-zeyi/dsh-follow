import test from 'node:test';
import assert from 'node:assert/strict';
import { visibleReplyStream } from '../server/im-visible-reply.mjs';

const command = JSON.stringify({ action: 'workbench', operation: 'start_topic_tracking', args: { question: '模型调用量' } });
const chunks = (text, kind = 'stop') => [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'text-delta', index: 0, text: text.slice(0, 9) },
  { type: 'text-delta', index: 0, text: text.slice(9) },
  { type: 'block-end', index: 0, block: { type: 'text', text } },
  { type: 'usage', usage: { inputTokens: 10 } },
  { type: 'finish', reason: { kind }, replayState: { raw: text } },
];

test('工作台指令只消费一次，分片、最终消息和重放状态均不暴露 JSON 或确认码', async () => {
  let calls = 0;
  const result = await Array.fromAsync(visibleReplyStream(chunks(command), async raw => {
    assert.equal(raw, command);
    calls++;
    return '已收到任务，请回复「确认 123456」';
  }));
  assert.equal(calls, 1);
  assert.doesNotMatch(JSON.stringify(result), /workbench|123456|start_topic_tracking/);
  assert.match(result[1].text, /已收到任务/);
  assert.equal(result[1].text, result[2].block.text);
  assert.equal(result[3].usage.inputTokens, 10);
});

test('截断、格式错误、混合说明和取消的响应均不执行，普通对话保留原始块', async () => {
  const never = () => assert.fail('unexpected dispatch');
  for (const stream of [chunks(command, 'max-tokens'), chunks(command.slice(0, -2)), chunks('执行 ' + command)]) {
    const reply = await Array.fromAsync(visibleReplyStream(stream, never));
    assert.doesNotMatch(JSON.stringify(reply), /workbench/);
  }
  await assert.rejects(Array.fromAsync(visibleReplyStream(chunks(command), never, AbortSignal.abort())));
  const ordinary = chunks('示例 {"name":"测试"}');
  assert.deepEqual(await Array.fromAsync(visibleReplyStream(ordinary, never)), ordinary);
});
