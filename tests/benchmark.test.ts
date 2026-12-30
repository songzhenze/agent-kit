import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateModel, fixture, summarize } from '../examples/benchmark.js';
import { memoryStore } from '../src/index.js';

test('评测模型共享同一日预算，普通离线基线不受影响', async t => {
  const { ledger, close } = memoryStore();
  t.after(close);
  const protection = { spendStore: ledger.spend,
    limits: { cost: { inputPerMillion: 1, outputPerMillion: 1, maxDailyCost: 0.000001 } } };
  const first = await evaluateModel(fixture, undefined, protection);
  assert.equal(first.matched, 1);
  const second = await evaluateModel(fixture, undefined, protection);
  assert.ok(second.rows.every(row => row.error === 'BUDGET_EXCEEDED' && row.calls === 0));
});

test('离线基线覆盖提取、工具调用与引用，报告不包含原始输入或响应', async () => {
  const result = await evaluateModel(fixture);
  assert.equal(result.matched, 12);
  assert.equal(result.total, 12);
  assert.equal(result.failed, 0);
  assert.equal(result.cost, null);
  assert.equal(result.ranks.length, 2);
  assert.equal(result.rows.filter(r => r.calls === 2).length, 4);
  assert.doesNotMatch(JSON.stringify(result), /AB-102|商品退换|订单号/);
});

test('评测按全样本计算准确率和最近秩延迟，用量不完整时不推算费用', () => {
  const price = { currency: 'USD', inputPerMillion: 2, outputPerMillion: 3 };
  const rows = Array.from({ length: 20 }, (_, i) => ({
    id: String(i), elapsedMs: 20 - i, correct: i < 15, group: 'tool' as const, metered: 1, calls: 1,
    usage: { inputTokens: 10, outputTokens: 2 }, error: i === 19 ? 'INVALID_OUTPUT' as const : undefined,
  }));
  const result = summarize(rows, price);
  assert.deepEqual([result.accuracy, result.failed, result.p50, result.p95], [0.75, 1, 10, 19]);
  assert.equal(result.cost, 520 / 1e6);
  rows[0]!.calls++;
  assert.equal(summarize(rows, price).cost, null);
});
