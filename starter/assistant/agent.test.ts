import assert from 'node:assert/strict';
import test from 'node:test';
import { createRuntime } from '../src/index.js';
import { agent, assistant, offline } from './agent.js';
import profile from '../examples/profile.json' with { type: 'json' };

test('本行业字段、原文行号、重复请求和多值核对', async (t) => {
  const runtime = createRuntime({ project: agent.id, model: offline });
  t.after(runtime.close);
  runtime.register(agent);
  assert.equal(agent.action, undefined);
  const run = (text: string, requestKey: string) => runtime.start(agent.id, { text }, {
    actor: { id: 'worker', roles: ['run'] }, requestKey,
  });
  const task = await run(assistant.sample, 'sample');
  assert.equal(task.status, 'succeeded');
  assert.deepEqual(agent.output.parse(task.result).fields, profile.fields.map(({ name, example }, i) => ({
    name, status: '待核对', candidates: [{ value: example, line: i + 1 }],
  })));
  assert.equal((await run(assistant.sample, 'sample')).id, task.id);
  const { name } = profile.fields[0]!;
  const result = await run(name + ': A\n' + name + ': B', 'conflict');
  const fields = agent.output.parse(result.result).fields;
  assert.equal(fields[0]!.status, '多值待核对');
  assert.ok(fields.slice(1).every(f => f.status === '未提取'));
});
