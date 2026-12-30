import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { createRuntime, type createTextAssistant } from '../src/index.js';
import { configuredLimits, configuredModel, configuredSpendLedger, logProtection } from '../src/service.js';
import { limits } from '../src/limits.js';

const cases = z.array(z.strictObject({
  text: z.string().min(1).max(8000),
  expected: z.record(z.string(), z.array(z.string().min(1).max(120)).max(12)),
})).min(1).max(50);

// The expected values stay local. Do not print source material or predictions.
export async function evaluate(assistant: ReturnType<typeof createTextAssistant>, file: string, live: boolean) {
  const { agent, offline, names } = assistant;
  const samples = cases.parse(JSON.parse(await readFile(file, 'utf8')));
  for (const { text, expected } of samples) {
    if (!text.trim() || Object.keys(expected).length !== names.length ||
      names.some(name => !Object.hasOwn(expected, name) ||
        expected[name]!.some(value => !text.includes(value)) ||
        expected[name]!.length !== new Set(expected[name]).size)) throw new Error('INVALID_CASE');
  }
  if (live && process.env.MODEL_MODE !== 'live') throw new Error('INVALID_CONFIG');
  const model = live ? configuredModel(offline) : offline;
  const policy = live ? configuredLimits('shared') : limits({ perUser: false });
  const ledger = await configuredSpendLedger(policy);
  const runtime = createRuntime({ project: agent.id, model, limits: policy,
    spendStore: ledger?.spend, onProtection: logProtection });
  const report = { total: samples.length, matched: 0, failed: 0, missing: 0, unexpected: 0, mismatchRows: [] as number[] };
  try {
    runtime.register(agent);
    for (const [index, { text, expected }] of samples.entries()) {
      const task = await runtime.start(agent.id, { text }, {
        actor: { id: 'evaluation', roles: ['run'] }, requestKey: 'sample-' + index,
      });
      if (task.status !== 'succeeded') {
        report.failed++;
        report.mismatchRows.push(index + 1);
        continue;
      }
      let exact = true;
      for (const { name, candidates } of agent.output.parse(task.result).fields) {
        const actual = new Set(candidates.map(c => c.value));
        const missing = expected[name]!.filter(v => !actual.has(v)).length;
        const extra = candidates.filter(c => !expected[name]!.includes(c.value)).length;
        report.missing += missing;
        report.unexpected += extra;
        if (missing || extra) exact = false;
      }
      if (exact) report.matched++;
      else report.mismatchRows.push(index + 1);
    }
    return report;
  } finally { await Promise.all([runtime.close(), ledger?.close()]); }
}
