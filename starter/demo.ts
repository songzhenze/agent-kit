import { createRuntime } from '../src/index.js';
import { agent, offline } from './agent.js';

const runtime = createRuntime({ project: agent.id, model: offline });
try {
  runtime.register(agent);
  const task = await runtime.start(agent.id, { text: '这是一个独立运行的示例。' }, {
    actor: { id: 'sample', roles: ['run'] }, requestKey: 'demo',
  });
  if (task.status !== 'succeeded') throw new Error(task.error);
  console.log(task.result);
} finally { await runtime.close(); }
