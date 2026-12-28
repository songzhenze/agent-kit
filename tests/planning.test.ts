import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { z } from 'zod';
import {
  createChatModel, createRuntime, defineAgent, defineTool, fakeModel, KitError,
  type Limits, type Model, type ModelRequest,
} from '../src/index.js';

const actor = { id: 'alice', roles: ['run'] };
const opts = { actor, requestKey: 'one' };
const input = { topic: 'private-topic' };
const answer = { count: 3 };
const finish = { plan: [], next: { finish: answer } };
const find = { plan: ['private-plan', '读取数量'], next: { tool: 'lookup', input: { id: 1 } } };
const lookup = defineTool({
  name: 'lookup', description: '按编号取记录',
  input: z.strictObject({ id: z.int().positive() }), output: z.strictObject({ code: z.string() }),
  authorize: (who, args) => who.roles.includes('run') && args.id < 10,
  async read({ id }, ctx) {
    return { code: 'private-code-' + id + '-' + ctx.actor.id };
  },
});
const count = defineTool({
  name: 'count', description: '按记录代码查数量',
  input: lookup.output, output: z.int(),
  authorize: (who, args) => args.code.endsWith('-' + who.id),
  async read({ code }) { return code === 'private-code-1-alice' ? 3 : 0; },
});
const spec = defineAgent({
  id: 'search', version: '1', system: '查询数量',
  input: z.strictObject({ topic: z.string() }), output: z.strictObject({ count: z.int() }),
  authorize: who => who.roles.includes('run'),
  planning: { tools: [lookup, count] },
});

function fixture(t: TestContext, model: Model, limits?: Partial<Limits>) {
  const events: unknown[] = [];
  const app = createRuntime({ project: 'test', model, limits, onEvent: event => events.push(event) });
  t.after(app.close);
  return { app, events };
}

test('ReAct 根据两次不同工具的观测修订计划，业务校验看到完整证据，日志与任务无原文', async t => {
  const requests: ModelRequest[] = [];
  const { app, events } = fixture(t, fakeModel(request => {
    requests.push(request);
    const { observations } = request.input as { observations: { output: unknown }[] };
    if (!observations.length) return find;
    if (observations.length === 1)
      return { plan: ['读取数量'], next: { tool: 'count', input: observations[0]!.output } };
    return { plan: [], next: { finish: { count: observations[1]!.output } } };
  }));
  app.register({ ...spec, validate(result, original, _, seen) {
    return original.topic === input.topic && seen.length === 2 && seen[1]?.output === result.count;
  } });
  const task = await app.start(spec.id, input, opts);
  assert.equal(task.status, 'succeeded', task.error);
  assert.deepEqual(task.result, answer);
  assert.deepEqual(task.rounds, [{ planSize: 2, tool: 'lookup' }, { planSize: 1, tool: 'count' }, { planSize: 0 }]);
  assert.equal(task.metrics?.steps, 5);
  assert.equal(task.metrics?.reads, 2);
  assert.deepEqual(requests[1]?.input, {
    input, plan: find.plan, roundsLeft: 2, omitted: 0,
    observations: [{ ...find.next, output: { code: 'private-code-1-alice' } }],
  });
  assert.equal((await app.start(spec.id, input, opts)).id, task.id);
  assert.equal(requests.length, 3);
  assert.doesNotMatch(JSON.stringify([task, events]), /private-/);
});

test('注册时拒绝重名、空清单、越界轮数、缺少授权及与写动作同名的工具', t => {
  const { app } = fixture(t, fakeModel(() => finish));
  for (const planning of [
    { tools: [] }, { tools: [count, count] }, { tools: [lookup], maxRounds: 0 },
    { tools: [lookup], maxRounds: 17 }, { tools: [{ ...lookup, authorize: undefined! }] },
  ]) assert.throws(() => app.register({ ...spec, planning }), { code: 'INVALID_CONFIG' });
  assert.throws(() => app.register({ ...spec, action: {
    name: lookup.name, authorize: () => true, current: () => true, execute: async () => answer,
  } }), { code: 'INVALID_CONFIG' });
});

test('越权、伪造工具、非法参数、无计划、死循环、工具坏数据、校验失败均不会送审', async t => {
  for (const [value, error, reads] of [
    [{ ...find, next: { ...find.next, input: { id: 10 } } }, 'FORBIDDEN', 0],
    [{ ...find, next: { ...find.next, tool: 'save' } }, 'INVALID_OUTPUT', 0],
    [{ ...find, next: { ...find.next, input: { id: 1, actor } } }, 'INVALID_OUTPUT', 0],
    [{ ...find, plan: [] }, 'INVALID_OUTPUT', 0],
    [find, 'INVALID_OUTPUT', 1],
    [find, 'TOOL_ERROR', 1],
    [finish, 'INVALID_OUTPUT', 0],
  ] as const) {
    let calls = 0;
    const { app } = fixture(t, fakeModel(() => value));
    app.register({ ...spec, planning: { tools: [{ ...lookup, async read() {
      calls++;
      return error === 'TOOL_ERROR' ? { code: 100 } : { code: 'ok' };
    } }] }, validate: () => false, action: {
      name: 'save', authorize: () => true, current: () => true, execute: async () => assert.fail(),
    } });
    const task = await app.start(spec.id, input, opts);
    assert.equal(task.status, 'failed');
    assert.equal(task.error, error);
    assert.equal(calls, reads);
    assert.equal(task.result, undefined);
  }
});

test('多轮费用、总 token 与输出上限按剩余额度执行，超限或缺用量不采用结论', async t => {
  for (const mode of ['pass', 'cost', 'tokens', 'missing']) {
    const received: number[] = [];
    const { app } = fixture(t, { name: 'meter', async generate({ maxTokens }) {
      received.push(maxTokens);
      return {
        value: received.length === 1 ? find : finish,
        usage: mode === 'missing' && received.length === 2 ? undefined : { inputTokens: 10, outputTokens: 8 },
      };
    } }, {
      maxOutputTokens: 12, maxTotalTokens: mode === 'tokens' ? 29 : 100,
      cost: { inputPerMillion: 1, outputPerMillion: 2, maxCost: mode === 'cost' ? 0.000046 : 0.000052 },
    });
    app.register(spec);
    const task = await app.start(spec.id, input, opts);
    assert.deepEqual(received, [12, mode === 'tokens' ? 11 : mode === 'cost' ? 10 : 12]);
    assert.equal(task.metrics?.calls, 2);
    if (mode !== 'missing') assert.deepEqual(task.usage, { inputTokens: 20, outputTokens: 16, estimatedCost: 0.000052 });
    assert.equal(task.status, mode === 'pass' ? 'succeeded' : 'failed');
    if (mode !== 'pass') assert.equal(task.error, 'BUDGET_EXCEEDED');
  }
});

test('轮数、剩余步骤或总量耗尽时不再发起无用读取，BUSY 重试重新鉴权', async t => {
  for (const mode of ['rounds', 'steps', 'tokens', 'retry']) {
    let reads = 0;
    const { app } = fixture(t, {
      name: 'budget', async generate() { return { value: find, usage: { inputTokens: 5, outputTokens: 5 } }; },
    }, { maxSteps: mode === 'steps' ? 2 : 6, maxTotalTokens: mode === 'tokens' ? 10 : 100 });
    app.register({ ...spec, planning: { maxRounds: mode === 'rounds' ? 1 : 3, tools: [
      { ...lookup, authorize: () => !reads, async read() { reads++; throw new KitError('BUSY'); } },
    ] } });
    const task = await app.start(spec.id, input, opts);
    assert.equal(reads, mode === 'retry' ? 1 : 0);
    assert.equal(task.error, mode === 'retry' ? 'FORBIDDEN' : 'BUDGET_EXCEEDED');
  }
});

test('向模型报告的剩余轮数已扣除审批、写入和实际发生的读取重试', async t => {
  const rounds: number[] = [];
  let reads = 0;
  const { app } = fixture(t, fakeModel(({ input }) => {
    rounds.push((input as { roundsLeft: number }).roundsLeft);
    return rounds.length === 1 ? find : finish;
  }), { maxSteps: 7 });
  app.register({ ...spec,
    planning: { tools: [{ ...lookup, async read() {
      if (!reads++) throw new KitError('BUSY');
      return { code: 'ok' };
    } }] },
    action: { name: 'save', authorize: () => true, current: () => true, execute: async () => answer },
  });
  const task = await app.start(spec.id, input, opts);
  assert.equal(task.status, 'waiting');
  assert.deepEqual(rounds, [3, 1]);
  assert.equal(task.metrics?.reads, 2);
});

test('取消和超时覆盖整个循环，工具迟到不会启动下一轮', async t => {
  for (const cancel of [true, false]) {
    const ready = Promise.withResolvers<void>();
    const result = Promise.withResolvers<unknown>();
    const controller = new AbortController();
    let calls = 0;
    const { app } = fixture(t, fakeModel(() => { calls++; return find; }), { timeoutMs: 80 });
    app.register({ ...spec, planning: { tools: [{ ...lookup, async read() { ready.resolve(); return result.promise; } }] } });
    const running = app.start(spec.id, input, { ...opts, signal: controller.signal });
    await ready.promise;
    if (cancel) controller.abort();
    const task = await running;
    assert.equal(task.error, cancel ? 'CANCELLED' : 'TIMEOUT');
    result.resolve({ code: 'late' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 1);
  }
});

test('上下文超限只移除较早的整条观测，保留最近结果，业务校验仍可读取全部记录', async t => {
  const inputs: unknown[] = [];
  const { app } = fixture(t, fakeModel(({ input }) => {
    inputs.push(input);
    const id = inputs.length;
    return id > 2 ? finish : { plan: ['查'], next: { tool: 'lookup', input: { id } } };
  }), { maxInputBytes: 400 });
  app.register({ ...spec, planning: { tools: [{ ...lookup, async read() { return { code: 'a'.repeat(170) }; } }] },
    validate: (_, __, ___, seen) => seen.length === 2 });
  assert.equal((await app.start(spec.id, input, opts)).status, 'succeeded');
  assert.equal((inputs[2] as { omitted: number }).omitted, 1);
  assert.match(JSON.stringify(inputs[2]), /"id":2/);
  assert.ok(inputs.every(data => Buffer.byteLength(JSON.stringify(data)) <= 400));
});

test('LangChain 使用真实结构化请求完成工具选择与结束，网络响应由本地模拟', async t => {
  for (const method of ['jsonSchema', 'functionCalling'] as const) {
    const bodies: string[] = [];
    const { app } = fixture(t, createChatModel({
      model: 'fixture', apiKey: 'test-only', method, async fetch(_, init) {
        bodies.push(String(init?.body));
        const content = JSON.stringify(bodies.length === 1 ? find : finish);
        const tool = method === 'functionCalling';
        const message = tool ? { role: 'assistant', content: null, tool_calls: [
          { id: 'call', type: 'function', function: { name: 'result', arguments: content } },
        ] } : { role: 'assistant', content };
        return Response.json({ id: 'example', model: 'fixture', object: 'chat.completion',
          choices: [{ index: 0, finish_reason: tool ? 'tool_calls' : 'stop', message }] });
      },
    }));
    app.register(spec);
    const task = await app.start(spec.id, input, opts);
    assert.equal(task.status, 'succeeded', task.error);
    assert.equal(bodies.length, 2);
    assert.match(bodies[0]!, /按编号取记录/);
    assert.match(bodies[1]!, /private-code-1-alice/);
  }
});

test('Trace 按顺序记录工具重试并定位错误，隔离原文和工具返回值', async t => {
  let calls = 0;
  const { app } = fixture(t, fakeModel(() => find));
  app.register({ ...spec, planning: { tools: [{ ...lookup, async read() {
    if (!calls++) throw new KitError('BUSY');
    return { code: 'private-response' };
  } }] } });
  const task = await app.start(spec.id, input, opts);
  const trace = (await app.get(task.id, actor)).trace!;
  assert.equal(task.error, 'INVALID_OUTPUT');
  assert.deepEqual(trace.map(s => s.stage), ['model', 'plan', 'tool', 'tool', 'model', 'plan']);
  assert.deepEqual(trace.filter(s => s.tool).map(s => [s.tool, s.attempt, s.error]),
    [['lookup', 1, 'BUSY'], ['lookup', 2, undefined]]);
  assert.equal(trace.at(-1)?.error, 'INVALID_OUTPUT');
  assert.ok(trace.every((s, i) => s.seq === i + 1 && s.durationMs >= 0 && s.startedAt > 0));
  assert.doesNotMatch(JSON.stringify(trace), /private|alice/);
});
