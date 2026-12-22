import { appendFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { createRuntime, defineAgent, fakeModel, postgresStore, sqliteStore } from '../src/index.js';
import { operator, reviewer } from '../examples/agents.js';

const [mode, directory, project, id, database] = process.argv.slice(2);
if (!directory || !project || !mode) throw new Error('Missing test parameters');
const input = z.strictObject({ text: z.string() });
const source = z.strictObject({ revision: z.int() });
const agent = defineAgent({
  id: 'restart-agent', version: '1', input,
  output: z.strictObject({ body: z.string() }),
  system: 'Return the input text.',
  authorize: (actor) => actor.roles.includes('run'),
  reader: {
    name: 'read', output: source,
    async read() {
      if (mode !== 'prepare') throw new Error('reader reran after restart');
      return { revision: 1 };
    },
  },
  action: {
    name: 'record',
    authorize: (actor) => actor.roles.includes('review'),
    current: () => true,
    async execute(payload, context) {
      // Intentionally non-idempotent. Record every attempt before the simulated crash.
      appendFileSync(join(directory, 'writes.log'), context.idempotencyKey + '\n', { mode: 0o600 });
      if (mode === 'crash') process.kill(process.pid, 'SIGKILL');
      return { saved: payload.body };
    },
  },
});
const model = fakeModel((request) => {
  if (mode !== 'prepare') throw new Error('model reran after restart');
  const data = z.strictObject({ input, source }).parse(request.input);
  return { body: data.input.text };
});
const storage = database === 'PostgreSQL'
  ? await postgresStore(process.env.TEST_DATABASE_URL!) : sqliteStore(directory);
const runtime = createRuntime({ project, model, storage });
runtime.register(agent);

try {
  if (mode === 'prepare') {
    const task = await runtime.start(agent.id, { text: 'cross-process' }, {
      actor: operator, requestKey: 'restart-request',
    });
    writeSync(1, JSON.stringify(task));
    process.exit(0); // Intentional abrupt exit without closing either store.
  }
  if (!id) throw new Error('missing task id');
  const task = await runtime.get(id, reviewer);
  if (mode === 'approve' || mode === 'crash') {
    const result = await runtime.decide(id, { actor: reviewer, approve: true, revision: 1 });
    writeSync(1, JSON.stringify(result));
  } else if (mode === 'recover') {
    writeSync(1, JSON.stringify({ before: task.status, task: await runtime.recover(id, reviewer) }));
  } else throw new Error('unknown mode');
} catch (error) {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'FAILED';
  writeSync(1, code);
  process.exitCode = 2;
} finally {
  await runtime.close();
}
