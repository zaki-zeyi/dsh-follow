import test from 'node:test';
import assert from 'node:assert/strict';
import { imCommand } from '../server/im-visible-reply.mjs';
import { workbenchTool } from '../server/native-im-preset.mjs';
import { workbenchActionPrompt } from '../server/im-workbench-actions.mjs';

const command = JSON.stringify({ action: 'workbench', operation: 'start_topic_tracking', args: { question: '模型调用量' } });

test('兼容模式只识别完整操作，截断、混合说明、嵌套指令均不执行', () => {
  assert.equal(imCommand(command), command);
  assert.equal(imCommand('示例 {"name":"测试"}'), undefined);
  for (const text of [command.slice(0, -2), '执行 ' + command, JSON.stringify({ action: 'reply', text: command })]) {
    assert.equal(imCommand(text), null);
  }
});

test('同一个原生会话可反复调用同一接口，每次均返回独立的结果', async () => {
  const calls = [];
  const tool = workbenchTool('wechat', (raw, exec) => {
    calls.push([JSON.parse(raw), exec.callId]);
    return '操作结果 ' + exec.callId;
  });
  const prompt = workbenchActionPrompt('2026-12-20');
  for (const op of tool.parameters.properties.operation.enum) assert.ok(prompt.includes(op));
  assert.doesNotMatch(prompt, /仅输出|只能|下一步|后台|每一步|先追问|只按最新/);
  const args = { operation: 'get_schedule', args: { kind: 'daily' } };
  for (let i = 0; i < 105; i++) {
    const result = await tool.execute(args, { callId: String(i) });
    assert.deepEqual(tool.output.render(args, result), [{ type: 'text', text: '操作结果 ' + i }]);
  }
  assert.equal(calls.length, 105);
  assert.deepEqual(calls.at(-1), [{ action: 'workbench', ...args }, '104']);
  assert.match(await tool.execute({ action: 'confirm_retry' }, {}), /无法识别/);
  assert.equal(calls.length, 105);
});
