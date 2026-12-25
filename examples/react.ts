import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { createRuntime, defineAgent, defineTool, fakeModel, sqliteStore } from '../src/index.js';

const actor = { id: 'member', roles: ['run'] };
const room = z.enum(['松厅', '竹厅']);
const check = defineTool({
  name: 'availability', description: '查询指定会议室在周五上午是否空闲',
  input: z.strictObject({ room }), output: z.strictObject({ free: z.boolean() }),
  authorize: who => who.roles.includes('run'),
  async read({ room }) { return { free: room === '竹厅' }; },
});
const agent = defineAgent({
  id: 'rooms', version: '1', system: '推荐周五上午空闲的会议室。先查偏好，再查备选。只查询，不预订。',
  input: z.strictObject({ question: z.string() }),
  output: z.strictObject({ recommendation: room }),
  authorize: who => who.roles.includes('run'),
  planning: { tools: [check], maxRounds: 3 },
  memory: {
    keys: ['preferredRoom'],
    summarize: (_, result) => '上次建议' + result.recommendation,
  },
  validate(result, _input, _source, observations) {
    return observations.some(item => check.input.parse(item.input).room === result.recommendation
      && check.output.parse(item.output).free);
  },
});

// This fixture makes its next choice from actual observations, without a network call.
const model = fakeModel(({ input }) => {
  const { memory, observations } = z.object({
    memory: z.object({ facts: z.array(z.object({ key: z.string(), value: room })), history: z.array(z.string()) }),
    observations: z.array(z.object({ input: check.input, output: check.output })),
  }).parse(input);
  const available = observations.find(item => item.output.free);
  if (available) return { plan: [], next: { finish: { recommendation: available.input.room } } };
  const preferred = memory.facts.find(item => item.key === 'preferredRoom')?.value ?? '竹厅';
  const choice = observations.length === 0 ? preferred : preferred === '松厅' ? '竹厅' : '松厅';
  console.log(observations.length ? '首选已占用，改查' : '按偏好查询', choice);
  return { plan: ['核实空闲状态', '给出建议'], next: { tool: check.name, input: { room: choice } } };
});

const directory = await mkdtemp(join(tmpdir(), 'kit-rooms-'));
function open() {
  const app = createRuntime({ project: 'office', model, storage: sqliteStore(directory) });
  app.register(agent);
  return app;
}
try {
  const first = open();
  try {
    await first.remember(agent.id, { actor, key: 'preferredRoom', value: '松厅' });
  } finally { await first.close(); }

  const app = open();
  try {
    const opts = { actor, requestKey: 'meeting-1', sessionId: 'friday' };
    const task = await app.start(agent.id, { question: '周五上午建议去哪间？' }, opts);
    assert.equal(task.status, 'succeeded', task.error);
    assert.equal(task.metrics?.calls, 3);
    assert.deepEqual(task.result, { recommendation: '竹厅' });
    console.log('建议', task.result, '执行记录', task.rounds);
    const current = await app.recall(agent.id, opts);
    const next = await app.recall(agent.id, { actor, sessionId: 'next-week' });
    assert.deepEqual(current.history, ['上次建议竹厅']);
    assert.deepEqual(next.history, []);
    assert.deepEqual(next.facts, [{ key: 'preferredRoom', value: '松厅' }]);
    console.log('当前会话', current, '新会话', next);
    await app.forget(agent.id, { actor, all: true });
    assert.deepEqual(await app.recall(agent.id, opts), { facts: [], history: [] });
  } finally { await app.close(); }
} finally { await rm(directory, { recursive: true, force: true }); }
