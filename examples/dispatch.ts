import assert from 'node:assert/strict';
import { z } from 'zod';
import {
  createRuntime, defineAgent, defineRole, defineTool, fakeModel, type Actor, type Contribution, type ModelRequest,
} from '../src/index.js';

// Fictional orders. A pickup requires no carrier check.
export const orders = {
  S100: { order: 'S100', sku: 'box', quantity: 8, route: 'east' },
  S200: { order: 'S200', sku: 'bag', quantity: 6, route: 'west' },
  S300: { order: 'S300', sku: 'box', quantity: 5, route: 'pickup' },
} as const;
const sku = z.enum(['box', 'bag']);
const route = z.enum(['east', 'west']);
const order = z.strictObject({
  order: z.enum(['S100', 'S200', 'S300']), sku, quantity: z.int().positive(), route: route.or(z.literal('pickup')),
});
const allowed = (actor: Actor) => actor.roles.includes('dispatch');
const stock = defineTool({
  name: 'checkStock', description: '查询商品可用库存', authorize: allowed,
  input: z.strictObject({ sku }), output: z.strictObject({ available: z.int().nonnegative() }),
  async read({ sku }) { return { available: sku === 'box' ? 12 : 3 }; },
});
const carrier = defineTool({
  name: 'checkCarrier', description: '查询线路今天能否揽收', authorize: allowed,
  input: z.strictObject({ route }), output: z.strictObject({ ready: z.boolean() }),
  async read({ route }) { return { ready: route === 'east' }; },
});

const inventory = defineRole({
  name: 'inventory', description: '所有订单都要核对库存', system: '查询指定商品的可用库存，返回实际数量。',
  input: stock.input, output: stock.output, authorize: allowed, planning: { tools: [stock], maxRounds: 2 },
  validate(result, input, seen) {
    return seen.some(s => stock.input.parse(s.input).sku === input.sku &&
      stock.output.parse(s.output).available === result.available);
  },
});
const shipping = defineRole({
  name: 'shipping', description: '非自提订单核对今日揽收', system: '查询指定线路，返回今天能否揽收。',
  input: carrier.input, output: carrier.output, authorize: allowed, planning: { tools: [carrier], maxRounds: 2 },
  validate(result, input, seen) {
    return seen.some(s => carrier.input.parse(s.input).route === input.route &&
      carrier.output.parse(s.output).ready === result.ready);
  },
});

const assessment = z.strictObject({
  available: z.int().nonnegative(), ready: z.boolean().nullable(),
  decision: z.enum(['先补货', '改期发货', '可自提', '可发货']),
});

function assess(input: z.infer<typeof order>, results: readonly Contribution[]): z.infer<typeof assessment> {
  const { available } = stock.output.parse(results.find(r => r.role === inventory.name)?.output);
  const pickup = input.route === 'pickup';
  const ready = pickup ? null : carrier.output.parse(results.find(r => r.role === shipping.name)?.output).ready;
  const decision = available < input.quantity ? '先补货' : ready === false ? '改期发货' : pickup ? '可自提' : '可发货';
  return { available, ready, decision };
}

const result = assessment.extend({ order: order.shape.order, quantity: order.shape.quantity });
export function dispatchSummary(value: unknown) {
  const { available, ready, decision, ...input } = result.parse(value);
  const transport = ready === null ? '客户自提' : ready ? '今日可揽收' : '今日无法揽收';
  return input.order + ' · 库存 ' + available + ' 件，需求 ' + input.quantity + ' 件，' + transport + '，' + decision + '。';
}

export const dispatch = defineAgent({
  id: 'dispatch', version: '1', authorize: allowed, input: order, output: result,
  system: '评估订单能否今天发货。库存不足先补货，自提无需揽收且 ready 为 null，其他订单无法揽收时改期。只给建议。',
  collaboration: {
    roles: [inventory, shipping], maxTasks: 2,
    validatePlan(tasks, input) {
      return tasks.length === (input.route === 'pickup' ? 1 : 2) &&
        tasks.some(t => t.role === inventory.name && stock.input.parse(t.input).sku === input.sku) &&
        (input.route === 'pickup' || tasks.some(t => t.role === shipping.name && carrier.input.parse(t.input).route === input.route));
    },
  },
  validate(result, input, _source, _seen, _evidence, contributions) {
    const expected = assess(input, contributions);
    return result.order === input.order && result.quantity === input.quantity && result.available === expected.available &&
      result.ready === expected.ready && result.decision === expected.decision;
  },
});

// Only the model is simulated. The runtime handles role selection, tools, validation and metering.
export function dispatchReply({ input, collaboration }: ModelRequest) {
  if (!collaboration) throw new Error('Missing collaboration metadata');
  const data = input as { input: unknown; contributions: Contribution[]; observations?: { output: unknown }[] };
  if (collaboration.phase === 'decompose') {
    const { sku, route } = order.parse(data.input);
    return { tasks: [{ role: inventory.name, input: { sku } },
      ...(route === 'pickup' ? [] : [{ role: shipping.name, input: { route } }])] };
  }
  if (collaboration.phase === 'aggregate') {
    const input = order.parse(data.input);
    return { order: input.order, quantity: input.quantity, ...assess(input, data.contributions) };
  }
  const tool = collaboration.role === inventory.name ? stock : carrier;
  const observation = data.observations?.[0];
  return observation ? { plan: [], next: { finish: observation.output } }
    : { plan: [tool.description], next: { tool: tool.name, input: data.input } };
}

if (import.meta.main) {
  const app = createRuntime({ project: 'warehouse', model: fakeModel(dispatchReply), limits: { maxSteps: 8 } });
  try {
    app.register(dispatch);
    for (const input of Object.values(orders)) {
      const task = await app.start(dispatch.id, input, { actor: { id: 'member', roles: ['dispatch'] }, requestKey: input.order });
      assert.equal(task.status, 'succeeded', task.error);
      const workers = task.trace!.filter(span => span.role && span.stage === 'validate');
      assert.equal(workers.length, input.route === 'pickup' ? 1 : 2);
      console.log('分工', workers.map(span => span.subtask + '. ' + span.role).join(' → '));
      console.log('汇总', dispatchSummary(task.result));
      console.log('模型调用', task.metrics?.calls, '只读查询', task.metrics?.reads);
    }
  } finally { await app.close(); }
}
