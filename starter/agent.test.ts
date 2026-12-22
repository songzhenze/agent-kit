import assert from 'node:assert/strict';
import test from 'node:test';
import { createRuntime } from '../src/index.js';
import { agent, offline } from './agent.js';

test('新 Agent 独立运行，重复事件复用任务', async (t) => {
  const runtime = createRuntime({ project: agent.id, model: offline });
  t.after(runtime.close);
  runtime.register(agent);
  const run = () => runtime.start(agent.id, { text: '独立验收' }, {
    actor: { id: 'sample', roles: ['run'] }, requestKey: 'sample',
  });
  const task = await run();
  assert.equal(task.status, 'succeeded');
  assert.deepEqual(task.result, { summary: '独立验收' });
  assert.equal((await run()).id, task.id);
});
