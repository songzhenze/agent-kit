import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { createRuntime } from '../src/runtime.js';
import { KitError } from '../src/types.js';
import { limits, metering } from '../src/limits.js';

const base = { inputPerMillion: 1, outputPerMillion: 2, maxCost: 0.001 };

function errorCode(expected: string) {
  return (error: unknown) => error instanceof KitError && error.code === expected;
}

test('费用配置按同一币种校验，接受零输入或输出单价但不接受全零', () => {
  for (const cost of [
    { inputPerMillion: 0, outputPerMillion: 2, maxCost: 1 },
    { inputPerMillion: 2, outputPerMillion: 0, maxCost: 1 },
  ]) assert.deepEqual(limits({ cost }).cost, cost);
  for (const cost of [
    { inputPerMillion: -1, outputPerMillion: 2, maxCost: 1 },
    { inputPerMillion: 1, outputPerMillion: 2, maxCost: 0 },
    { inputPerMillion: 0, outputPerMillion: 0, maxCost: 1 },
    { inputPerMillion: Number.NaN, outputPerMillion: 2, maxCost: 1 },
    { inputPerMillion: Number.POSITIVE_INFINITY, outputPerMillion: 2, maxCost: 1 },
    { inputPerMillion: 1, outputPerMillion: 2, maxCost: 1, extra: 1 },
  ]) assert.throws(() => limits({ cost }), errorCode('INVALID_CONFIG'));
  const config = { ...base };
  const frozen = limits({ cost: config });
  config.maxCost = 2;
  assert.deepEqual(frozen.cost, base);
  assert.equal(Object.isFrozen(frozen.cost), true);
  assert.equal(limits().cost, undefined);
});

test('按实际输入和输出 token 计算 estimatedCost，并在超限时保留快照', () => {
  const limit = limits({ maxOutputTokens: 1000, cost: base });
  const meter = metering(limit);
  meter.charge('model');
  meter.record({ inputTokens: 200, outputTokens: 100 });
  assert.deepEqual(meter.snapshot().usage, {
    inputTokens: 200, outputTokens: 100, estimatedCost: 0.0004,
  });

  const over = metering(limits({ cost: { ...base, maxCost: 0.0003 } }));
  over.charge('model');
  assert.throws(() => over.record({ inputTokens: 200, outputTokens: 100 }), errorCode('BUDGET_EXCEEDED'));
  assert.deepEqual(over.snapshot().usage, {
    inputTokens: 200, outputTokens: 100, estimatedCost: 0.0004,
  });
});

test('启用费用上限时缺少真实用量失败关闭，未启用时保持原有行为', () => {
  const costed = metering(limits({ cost: base }));
  costed.charge('model');
  assert.throws(() => costed.record(), errorCode('BUDGET_EXCEEDED'));
  const free = metering(limits());
  assert.equal(free.record(), undefined);
  free.record({ inputTokens: 5, outputTokens: 2, estimatedCost: 999 });
  assert.deepEqual(free.snapshot().usage, { inputTokens: 5, outputTokens: 2 });
  assert.throws(() => costed.record({ inputTokens: NaN, outputTokens: 2 }), errorCode('INVALID_OUTPUT'));
});

test('outputLimit 结合输出 token 上限和输出费率，预算不足一个 token 时拒绝', () => {
  const limit = limits({
    maxOutputTokens: 1000,
    maxTotalTokens: 400,
    cost: { inputPerMillion: 1, outputPerMillion: 2, maxCost: 0.00015 },
  });
  const meter = metering(limit);
  assert.equal(meter.outputLimit(), 75);
  assert.equal(metering(limits({ ...limit, maxTotalTokens: 30 })).outputLimit(), 30);
  assert.equal(metering(limits({ ...limit, maxOutputTokens: 50 })).outputLimit(), 50);
  const cost = { ...base, outputPerMillion: 0 };
  assert.equal(metering(limits({ ...limit, cost })).outputLimit(), 400);
  const tiny = metering(limits({
    cost: { inputPerMillion: 1, outputPerMillion: 2, maxCost: 0.000001 },
  }));
  assert.throws(() => tiny.outputLimit(), errorCode('BUDGET_EXCEEDED'));
});

test('十进制单价与预算相等时允许通过，忽略模型自行上报的费用', () => {
  const meter = metering(limits({
    maxOutputTokens: 1_000_000, cost: { inputPerMillion: 0.1, outputPerMillion: 0.2, maxCost: 0.3 },
  }));
  meter.record({ inputTokens: 1_000_000, outputTokens: 1_000_000, estimatedCost: 999 });
  assert.deepEqual(meter.snapshot().usage, {
    inputTokens: 1_000_000, outputTokens: 1_000_000, estimatedCost: 0.3,
  });
});

test('任务在调用前限定最大输出，合计费用超限后拒绝送审并保存费用', async (t) => {
  const schema = z.strictObject({ text: z.string() });
  const actor = { id: 'operator', roles: ['run'] };
  const received: number[] = [];
  for (const maxCost of [0.0001, 0.000001]) {
    const runtime = createRuntime({
      project: 'budget',
      limits: { cost: { ...base, maxCost } },
      model: {
        name: 'fixture',
        async generate({ maxTokens }) {
          received.push(maxTokens);
          return {
            value: { text: 'draft' },
            usage: { inputTokens: 100, outputTokens: 50, estimatedCost: 0 },
          };
        },
      },
    });
    t.after(runtime.close);
    runtime.register({
      id: 'draft', version: '1', system: 'Draft a note.', authorize: () => true,
      input: schema, output: schema,
      action: {
        name: 'write', authorize: () => true, current: () => true,
        execute: async () => assert.fail('超限任务不能执行写入'),
      },
    });
    const task = await runtime.start('draft', { text: 'example' }, { actor, requestKey: 'one' });
    assert.equal(task.status, 'failed');
    assert.equal(task.error, 'BUDGET_EXCEEDED');
    assert.equal(task.result, undefined);
    const charged = maxCost === 0.0001;
    assert.equal(task.metrics?.calls, charged ? 1 : 0);
    const stored = await runtime.get(task.id, actor);
    assert.equal(stored.usage?.estimatedCost, charged ? 0.0002 : undefined);
  }
  assert.deepEqual(received, [50]);
});
