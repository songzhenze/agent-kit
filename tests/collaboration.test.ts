import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Pool } from 'pg';
import { z } from 'zod';
import {
  createChatModel, createRuntime, defineAgent, defineRole, fakeModel, postgresStore, sqliteStore,
  type Limits, type Model, type ModelRequest, type Role,
} from '../src/index.js';
import { dispatch, dispatchReply, orders } from '../examples/dispatch.js';

const actor = { id: 'member', roles: ['run', 'dispatch'] };
const opts = { actor, requestKey: 'event' };
const input = { text: 'private-request' };
const output = { total: 5 };
const left = defineRole({
  name: 'left', description: '核对左侧数量', system: 'private-left-system',
  input: z.strictObject({ item: z.string() }), output: z.strictObject({ count: z.int() }),
  authorize: (who, data) => who.roles.includes('run') && data.item.startsWith('private-'),
  validate: result => result.count >= 0,
});
const right = defineRole({
  name: 'right', description: '核对右侧数量', system: 'private-right-system',
  input: z.strictObject({ id: z.int() }), output: z.strictObject({ amount: z.int() }),
  authorize: (_, data) => data.id < 10,
});
const plan = { tasks: [{ role: 'left', input: { item: 'private-item' } }, { role: 'right', input: { id: 2 } }] };
const replies = [plan, { count: 3 }, { amount: 2 }, output];
const spec = defineAgent({
  id: 'sum', version: '1', system: '合计左右两侧的数量', authorize: who => who.roles.includes('run'),
  input: z.strictObject({ text: z.string() }), output: z.strictObject({ total: z.int() }),
  collaboration: { roles: [left, right], maxTasks: 2 },
  validate: (result, _, _source, _seen, _evidence, parts) => parts.length === 2 &&
    result.total === left.output.parse(parts[0]!.output).count + right.output.parse(parts[1]!.output).amount,
});

function fixture(t: TestContext, model: Model, limits?: Partial<Limits>) {
  const events: unknown[] = [];
  const app = createRuntime({ project: 'team', model, limits, onEvent: event => events.push(event) });
  t.after(app.close);
  return { app, events };
}

test('分解、角色隔离与汇总使用同一任务，保留脱敏链路，重试不重新分工', async t => {
  const requests: ModelRequest[] = [];
  const { app, events } = fixture(t, fakeModel(req => replies[requests.push(req) - 1]));
  app.register({ ...spec, memory: { keys: ['color'], summarize: (_, answer) => String(answer.total) },
    reader: { name: 'load', output: z.string(), async read() { return 'private-source'; } } });
  await app.remember(spec.id, { actor, key: 'color', value: 'private-memory' });
  const session = { ...opts, sessionId: 'meeting' };
  const task = await app.start(spec.id, input, session);
  assert.equal(task.status, 'succeeded', task.error);
  assert.deepEqual(task.result, output);
  assert.equal(task.metrics?.steps, 5);
  assert.deepEqual(requests.map(r => r.input), [
    { input, maxTasks: 2 }, plan.tasks[0]!.input, plan.tasks[1]!.input,
    { input, source: 'private-source', memory: { facts: [{ key: 'color', value: 'private-memory' }], history: [] },
      contributions: plan.tasks.map((task, i) => ({ ...task, output: replies[i + 1] })) },
  ]);
  assert.deepEqual(requests.slice(1, 3).map(r => r.system), [left.system, right.system]);
  assert.deepEqual(task.trace?.filter(s => s.stage === 'model').map(s => [s.phase, s.role, s.subtask]), [
    ['decompose', undefined, undefined], ['delegate', 'left', 1], ['delegate', 'right', 2], ['aggregate', undefined, undefined],
  ]);
  assert.equal((await app.start(spec.id, input, session)).id, task.id);
  assert.equal(requests.length, 4);
  assert.deepEqual((await app.recall(spec.id, session)).history, ['5']);
  assert.doesNotMatch(JSON.stringify([task, events]), /private-/);
  await assert.rejects(app.start(left.name, plan.tasks[0]!.input, opts), { code: 'NOT_FOUND' });
});

test('检查配置边界，禁止嵌套、写动作和同名角色', t => {
  const { app } = fixture(t, fakeModel(() => plan));
  for (const collaboration of [
    null, { roles: [] }, { roles: [left, left] }, { roles: [left], maxTasks: 0 }, { roles: [left], maxTasks: 9 },
    ...[{ name: 'bad role' }, { authorize: undefined }, { system: '' }, { output: null }, { action: {} },
      { collaboration: {} }, { planning: { tools: [] } }].map(change => ({ roles: [{ ...left, ...change }] })),
  ]) assert.throws(() => app.register({ ...spec, collaboration: collaboration as { roles: Role[] } }), { code: 'INVALID_CONFIG' });
  assert.throws(() => app.register({ ...spec, action: {
    name: 'left', authorize: () => true, current: () => true, execute: async () => output,
  } }), { code: 'INVALID_CONFIG' });
});

test('整份计划预检，非法、重复、越权或不符合业务规则的任务不会启动任何角色', async t => {
  const [a, b] = plan.tasks;
  for (const [tasks, error] of [
    [[], 'INVALID_OUTPUT'], [[a, b, a], 'INVALID_OUTPUT'], [[a, a], 'INVALID_OUTPUT'], [[a], 'INVALID_OUTPUT'],
    [[a, { role: 'save', input: {} }], 'INVALID_OUTPUT'], [[a, { ...b, input: { id: 2, actor } }], 'INVALID_OUTPUT'],
    [[a, { ...b, input: { id: 10 } }], 'FORBIDDEN'],
  ] as const) {
    const { app } = fixture(t, fakeModel(() => ({ tasks })));
    app.register({ ...spec, collaboration: { ...spec.collaboration!, validatePlan: tasks => tasks.length === 2 } });
    const task = await app.start(spec.id, input, opts);
    assert.equal(task.error, error);
    assert.equal(task.metrics?.calls, 1);
    assert.equal(task.result, undefined);
  }
});

test('子任务或汇总校验失败即停止，不生成部分提案，汇总前再次核对角色权限', async t => {
  for (const [mode, calls, error] of [
    ['schema', 2, 'INVALID_OUTPUT'], ['validate', 2, 'INVALID_OUTPUT'],
    ['revoked', 3, 'FORBIDDEN'], ['sum', 4, 'INVALID_OUTPUT'],
  ] as const) {
    let index = 0;
    const answers: unknown[] = [...replies];
    if (mode === 'schema') answers[1] = { count: '3' };
    if (mode === 'validate') answers[1] = { count: -1 };
    if (mode === 'sum') answers[3] = { total: 6 };
    const { app } = fixture(t, fakeModel(() => answers[index++]));
    app.register({ ...spec, collaboration: { roles: [
      { ...left, authorize: () => mode !== 'revoked' || index < 3 }, right,
    ] }, action: {
      name: 'save', authorize: () => true, current: () => true, execute: async () => assert.fail(),
    } });
    const task = await app.start(spec.id, input, opts);
    assert.equal(task.status, 'failed');
    assert.equal(task.error, error);
    assert.equal(task.metrics?.calls, calls);
    assert.equal(task.result, undefined);
    assert.equal(task.trace?.at(-1)?.error, error);
  }
});

test('按订单动态分工，每个角色使用自己的 ReAct 工具，保留后续角色与汇总的步数', async t => {
  const requests: ModelRequest[] = [];
  const { app } = fixture(t, fakeModel(req => { requests.push(req); return dispatchReply(req); }), { maxSteps: 8 });
  app.register(dispatch);
  const task = await app.start(dispatch.id, orders.S100, opts);
  assert.equal(task.status, 'succeeded', task.error);
  assert.equal(task.metrics?.calls, 6);
  assert.equal(task.metrics?.reads, 2);
  assert.deepEqual(task.trace?.filter(s => s.tool).map(s => [s.role, s.tool]),
    [['inventory', 'checkStock'], ['shipping', 'checkCarrier']]);
  assert.doesNotMatch(JSON.stringify(requests[3]!.input), /available|box|checkStock/);
  assert.equal(dispatch.output.parse(task.result).decision, '可发货');
  const short = await app.start(dispatch.id, orders.S200, { ...opts, requestKey: 'short' });
  assert.deepEqual(short.result, { order: 'S200', quantity: 6, available: 3, ready: false, decision: '先补货' });
  const pickup = await app.start(dispatch.id, orders.S300, { ...opts, requestKey: 'pickup' });
  assert.equal(pickup.metrics?.reads, 1);
  assert.equal(dispatch.output.parse(pickup.result).decision, '可自提');
  const { app: tight } = fixture(t, fakeModel(dispatchReply), { maxSteps: 5 });
  tight.register(dispatch);
  const limited = await tight.start(dispatch.id, orders.S100, opts);
  assert.equal(limited.error, 'BUDGET_EXCEEDED');
  assert.equal(limited.metrics?.reads, 0);
});

test('各阶段共享步数、总 token、项目日预算与整轮输入上限', async t => {
  for (const [limits, calls] of [
    [{ maxSteps: 2 }, 0], [{ maxSteps: 3 }, 1], [{ maxTotalTokens: 6 }, 3], [{ maxInputBytes: 100 }, 2],
    [{ cost: { maxDailyCost: 0.000004, inputPerMillion: 1, outputPerMillion: 1 } }, 2],
  ] as const) {
    let index = 0;
    const { app } = fixture(t, { name: 'meter', async generate() {
      return { value: replies[index++], usage: { inputTokens: 1, outputTokens: 1 } };
    } }, limits);
    app.register(spec);
    const task = await app.start(spec.id, input, opts);
    assert.equal(task.error, 'BUDGET_EXCEEDED');
    assert.equal(task.metrics?.calls, calls);
    assert.equal(task.usage?.outputTokens ?? 0, calls);
    if ('maxInputBytes' in limits) {
      assert.equal(task.trace?.at(-1)?.role, 'left');
      assert.equal(task.trace?.at(-1)?.error, 'BUDGET_EXCEEDED');
    }
    assert.equal(task.result, undefined);
  }
});

test('取消或超时时，迟到的子任务不会启动下个角色和汇总', async t => {
  for (const cancel of [true, false]) {
    const started = Promise.withResolvers<void>(), delayed = Promise.withResolvers<unknown>();
    let calls = 0;
    const { app } = fixture(t, fakeModel(() => {
      if (++calls === 1) return plan;
      started.resolve();
      return delayed.promise;
    }), { timeoutMs: cancel ? 2000 : 70 });
    app.register(spec);
    const running = app.start(spec.id, input, opts);
    await started.promise;
    if (cancel) await app.cancel((await app.start(spec.id, input, opts)).id, actor);
    const task = await running;
    assert.equal(task.error, cancel ? 'CANCELLED' : 'TIMEOUT');
    assert.equal(task.trace?.at(-1)?.role, 'left');
    assert.equal(task.trace?.at(-1)?.error, task.error);
    delayed.resolve(replies[1]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 2);
  }
});

test('角色不能调用其他角色的工具，即使角色权限在生成期间被撤销也不能发起查询', async t => {
  for (const mode of ['foreign', 'revoked']) {
    let allowed = true;
    const { app } = fixture(t, fakeModel(request => {
      if (request.collaboration?.phase === 'delegate') {
        if (mode === 'foreign')
          return { plan: ['查揽收'], next: { tool: 'checkCarrier', input: { route: 'east' } } };
        allowed = false;
      }
      return dispatchReply(request);
    }), { maxSteps: 8 });
    const roles = dispatch.collaboration!.roles.map(role => ({ ...role, authorize: () => allowed }));
    app.register({ ...dispatch, collaboration: { roles } });
    const task = await app.start(dispatch.id, orders.S100, opts);
    assert.equal(task.error, mode === 'foreign' ? 'INVALID_OUTPUT' : 'FORBIDDEN');
    assert.equal(task.metrics?.reads, 0);
    assert.equal(task.trace?.at(-1)?.role, 'inventory');
  }
});

test('仅汇总可见父任务 RAG，保留引用核对及后续文档权限检查', async t => {
  const requests: ModelRequest[] = [];
  const quote = '合计上限五件';
  let allowed = true;
  const { app } = fixture(t, fakeModel(request => {
    requests.push(request);
    if (request.collaboration?.phase === 'aggregate') return { result: output, citations: [{ ref: 1, quote }] };
    return replies[requests.length - 1];
  }));
  app.register({ ...spec, rag: {
    query: () => '合计上限', authorizeRead: () => allowed, authorizeWrite: () => true,
  } });
  await app.knowledge.upsert(spec.id, { id: 'limit', title: '数量限制', text: quote }, opts);
  const task = await app.start(spec.id, input, opts);
  assert.equal(task.status, 'succeeded', task.error);
  assert.equal((await app.knowledge.evidence(task.id, actor))[0]?.quote, quote);
  assert.doesNotMatch(JSON.stringify(requests.slice(0, 3).map(r => r.input)), /合计上限/);
  assert.match(JSON.stringify(requests[3]!.input), /合计上限/);
  allowed = false;
  await assert.rejects(app.get(task.id, actor), { code: 'FORBIDDEN' });
});

const url = process.env.TEST_DATABASE_URL;
for (const db of ['SQLite', 'PostgreSQL']) {
  test(db + ' 重启后只审批已校验的汇总，不重跑角色，重复批准被拦截', {
    skip: db === 'PostgreSQL' && !url && '需要专用 TEST_DATABASE_URL',
  }, async t => {
    const project = 'team-' + randomUUID();
    const directory = await mkdtemp(join(tmpdir(), 'agent-team-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const storage = () => db === 'PostgreSQL' ? postgresStore(url!) : sqliteStore(directory);
    if (db === 'PostgreSQL') t.after(async () => {
      const store = await storage();
      const pool = new Pool({ connectionString: url });
      try {
        for (const task of await store.ledger.list(project)) await store.saver.deleteThread(project + '/' + task.id);
        await pool.query('DELETE FROM agent_kit_tasks WHERE project = $1', [project]);
      } finally { await Promise.all([store.close(), pool.end()]); }
    });
    const reviewer = { id: 'reviewer', roles: ['review'] };
    let calls = 0, writes = 0;
    async function open() {
      const app = createRuntime({ project, storage: await storage(), model: fakeModel(() => replies[calls++]) });
      app.register({ ...spec, action: {
        name: 'save', authorize: who => who.roles.includes('review'), current: value => value.total === 5,
        async execute(value) { writes++; return value; },
      } });
      return app;
    }
    const first = await open();
    const pending = await first.start(spec.id, input, opts).finally(first.close);
    assert.equal(pending.status, 'waiting', pending.error);
    assert.equal(writes, 0);
    const app = await open();
    try {
      const decision = { actor: reviewer, approve: true, revision: pending.revision };
      assert.equal((await app.start(spec.id, input, opts)).id, pending.id);
      const done = await app.decide(pending.id, decision);
      assert.equal(done.status, 'succeeded', done.error);
      assert.deepEqual(done.receipt, output);
      assert.equal(done.metrics?.steps, 6);
      assert.equal(done.trace?.filter(s => s.phase === 'delegate').length, 4);
      assert.doesNotMatch(JSON.stringify(done), /private-/);
      await assert.rejects(app.decide(pending.id, decision), { code: 'CONFLICT' });
      assert.equal(calls, 4);
      assert.equal(writes, 1);
    } finally { await app.close(); }
  });
}

test('LangChain 结构化拆分协议包含角色、描述与参数约束，使用本地响应完成协作', async t => {
  for (const method of ['jsonSchema', 'functionCalling'] as const) {
    const requests: string[] = [];
    const { app } = fixture(t, createChatModel({
      model: 'test', apiKey: 'test-only', method, async fetch(_, init) {
        const content = JSON.stringify(replies[requests.push(String(init?.body)) - 1]);
        const tool = method === 'functionCalling';
        const message = tool ? { role: 'assistant', content: null, tool_calls: [
          { id: 'call', type: 'function', function: { name: 'result', arguments: content } },
        ] } : { role: 'assistant', content };
        return Response.json({ id: 'test', model: 'test', object: 'chat.completion',
          choices: [{ index: 0, finish_reason: tool ? 'tool_calls' : 'stop', message }] });
      },
    }));
    app.register(spec);
    const task = await app.start(spec.id, input, opts);
    assert.equal(task.status, 'succeeded', task.error);
    assert.equal(requests.length, 4);
    assert.match(requests[0]!, /核对左侧数量/);
    assert.match(requests[0]!, /核对右侧数量/);
    assert.doesNotMatch(requests[1]!, /private-request|private-right-system/);
    assert.match(requests[3]!, /contributions/);
  }
});
