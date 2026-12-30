import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { z } from 'zod';
import { createChatModel, createRuntime, defineAgent, postgresStore, sqliteStore } from '../dist/src/index.js';

// No network model or paid calls. Include the real adapter, task writes and
// response parsing in each pair. Alternate the order to limit warm-cache bias.
const schema = z.strictObject({ text: z.string() });
const agent = defineAgent({ id: 'verify', version: '1', input: schema, output: schema,
  system: '按原文返回内容。', authorize: () => true });
const input = { text: '会议室预订须提前两天。' };
const p95 = values => Number(values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1].toFixed(3));
const url = process.env.TEST_DATABASE_URL;

async function measure(database, storage) {
  const project = 'verify-' + randomUUID();
  const off = [], on = [], differences = [];
  const requests = [];
  const model = createChatModel({ model: 'fixture', apiKey: 'fixture-only', fetch: async (_, init) => {
    requests.push(String(init.body));
    return Response.json({ id: 'example', object: 'chat.completion', model: 'fixture',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(input) } }],
      usage: { prompt_tokens: 32, completion_tokens: 12 } });
  } });
  const runtime = limits => {
    const app = createRuntime({ project, model, storage, limits });
    app.register(agent);
    return app;
  };
  try {
    for (let batch = 0; batch <= 10; batch++) {
      // Two independent gates, one shared test database. Preserve default rate limits.
      const baseline = runtime({ perUser: false });
      const protectedApp = runtime({ maxTotalTokens: 12000,
        cost: { maxCost: 1, maxDailyCost: 50, inputPerMillion: 1, outputPerMillion: 2 } });
      for (let i = 0; i < 50; i++) {
        const actor = { id: 'member-' + i % 4, roles: [] };
        async function run(app) {
          const requestKey = randomUUID();
          const start = performance.now();
          const result = await app.start(agent.id, input, { actor, requestKey });
          const duration = performance.now() - start;
          assert.equal(result.status, 'succeeded', result.error);
          assert.equal(result.metrics.calls, 1);
          assert.deepEqual(result.result, input);
          assert.equal(result.usage.inputTokens, 32);
          assert.equal(result.usage.outputTokens, 12);
          return duration;
        }
        const [a, b] = i % 2 ? [await run(baseline), await run(protectedApp)] :
          [await run(protectedApp), await run(baseline)];
        assert.equal(requests.length, 2);
        assert.equal(requests[0], requests[1]);
        requests.length = 0;
        if (!batch) continue; // Discard 50 warmup pairs.
        const before = i % 2 ? a : b, after = i % 2 ? b : a;
        off.push(before);
        on.push(after);
        differences.push(after - before);
      }
    }
    const extra = p95(differences);
    console.log({ database, pairs: differences.length, offP95Ms: p95(off), onP95Ms: p95(on), pairedExtraP95Ms: extra });
    assert.ok(extra < 5, 'Paired P95 overhead must be below 5 ms');
  } finally {
    await storage.close();
    if (database === 'PostgreSQL') {
      const pool = new Pool({ connectionString: url });
      try {
        await pool.query('DELETE FROM agent_kit_spend WHERE project=$1', [project]);
        await pool.query('DELETE FROM agent_kit_tasks WHERE project=$1', [project]);
      } finally { await pool.end(); }
    }
  }
}

const directory = await mkdtemp(join(tmpdir(), 'agent-kit-verify-'));
try { await measure('SQLite', sqliteStore(directory)); }
finally { await rm(directory, { recursive: true, force: true }); }
if (url) await measure('PostgreSQL', await postgresStore(url));
else console.log('PostgreSQL skipped (provide a dedicated TEST_DATABASE_URL).');
