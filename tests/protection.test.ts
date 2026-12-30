import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Pool } from 'pg';
import { z } from 'zod';
import {
  configuredLimits, createChatModel, createEmbeddingModel, createReranker, createRuntime, defineAgent,
  localReranker, memoryStore, postgresStore, sqliteStore,
  type Model, type ProtectionEvent,
} from '../src/index.js';
import { gate, limits } from '../src/limits.js';

const actor = { id: 'private-member', roles: ['run'] };
const other = { id: 'other', roles: ['run'] };
const input = { text: 'private-content' };
const schema = z.strictObject({ text: z.string() });
const spec = defineAgent({ id: 'notes', version: '1', system: 'private-system',
  input: schema, output: schema, authorize: () => true });
const usage = { inputTokens: 2, outputTokens: 1 };
const cost = { inputPerMillion: 1, outputPerMillion: 2, maxDailyCost: 0.000020 };
const model: Model = { name: 'fixture', async generate() { return { value: input, usage }; } };
const options = (key: string) => ({ actor, requestKey: 'private-' + key });

test('启用保护前后模型请求体、调用次数、返回内容和 token 用量一致', async t => {
  const bodies: string[] = [];
  const model = createChatModel({ model: 'fixture', apiKey: 'test-only', fetch: async (_, init) => {
    bodies.push(String(init?.body));
    return Response.json({ id: 'fixture', model: 'fixture', object: 'chat.completion',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(input) } }],
      usage: { prompt_tokens: 2, completion_tokens: 1 } });
  } });
  const noAccess = async () => { throw new Error('日预算关闭时不应访问账本'); };
  for (const enabled of [false, true]) {
    const app = createRuntime({ project: 'normal', model,
      limits: enabled ? { maxTotalTokens: 12000, cost: { ...cost, maxCost: 1 } } : { perUser: false },
      spendStore: enabled ? undefined : { total: noAccess, add: noAccess } });
    t.after(app.close);
    app.register(spec);
    const task = await app.start(spec.id, input, options('1'));
    assert.equal(task.metrics?.calls, 1);
    assert.deepEqual(task.result, input);
    assert.equal(task.usage?.inputTokens, 2);
    assert.equal(task.usage?.outputTokens, 1);
  }
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0], bodies[1]);
});

test('适配器拒绝截断回答也能结算供应商已上报的用量，不携带原文', async t => {
  const events: ProtectionEvent[] = [];
  let calls = 0;
  const model = createChatModel({ model: 'fixture', apiKey: 'test-only', fetch: async () => {
    calls++;
    return Response.json({ id: 'fixture', model: 'fixture', object: 'chat.completion',
      choices: [{ index: 0, finish_reason: 'length', message: { role: 'assistant', content: JSON.stringify(input) } }],
      usage: { prompt_tokens: 16, completion_tokens: 2 } });
  } });
  const app = createRuntime({ project: 'truncated', model, limits: { cost }, onProtection: e => events.push(e) });
  t.after(app.close);
  app.register(spec);
  const task = await app.start(spec.id, input, options('1'));
  assert.equal(task.error, 'INVALID_OUTPUT');
  assert.equal(task.result, undefined);
  assert.equal((await app.start(spec.id, input, options('2'))).error, 'BUDGET_EXCEEDED');
  assert.equal(calls, 1);
  assert.equal(events[0]?.kind, 'daily_limit');
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

test('个人限制按成员独立计算，过期自动恢复，拒绝操作不占用全局额度', async () => {
  let time = 0;
  const events: unknown[] = [];
  const enter = gate(limits({ perMinute: 3, perUser: { perMinute: 2 } }), e => events.push(e), () => time);
  const run = (id: string) => enter(async () => 'ok', id);
  await run('one');
  time = 1;
  await run('one');
  await assert.rejects(run('one'), { code: 'USER_LIMIT' });
  await run('two');
  await assert.rejects(run('three'), { code: 'BUSY' });
  time = 60_000;
  await run('one');
  assert.deepEqual(events, [
    { kind: 'rate_limit', scope: 'user', reason: 'per_minute' },
    { kind: 'rate_limit', scope: 'runtime', reason: 'per_minute' },
  ]);
});

test('个人并发不足只拦截本人，取消后立即释放，日志异常不影响执行', async t => {
  const pending = Promise.withResolvers<void>();
  const events: ProtectionEvent[] = [];
  let calls = 0;
  const app = createRuntime({ project: 'one', limits: { perUser: { concurrency: 1 } },
    onProtection(event) { events.push(event); throw new Error('private-log'); },
    model: { name: 'test', async generate() {
      if (++calls === 1) { pending.resolve(); return new Promise(() => {}); }
      return { value: input, usage };
    } } });
  t.after(app.close);
  app.register(spec);
  const controller = new AbortController();
  const first = app.start(spec.id, input, { ...options('first'), signal: controller.signal });
  await pending.promise;
  await assert.rejects(app.start(spec.id, input, { ...options('busy'), sessionId: 'new' }), { code: 'USER_LIMIT' });
  assert.equal((await app.start(spec.id, input, { ...options('other'), actor: other })).status, 'succeeded');
  controller.abort();
  assert.equal((await first).status, 'cancelled');
  assert.equal((await app.start(spec.id, input, options('busy'))).status, 'succeeded');
  assert.equal(calls, 3);
  assert.equal(events[0]?.kind, 'rate_limit');
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

test('共享身份仅受全局限制，离线不启用消费预算，线上配置校验与默认值', async () => {
  const offline = configuredLimits('shared', { MODEL_MODE: 'offline', AGENT_DAILY_COST: 'broken',
    AGENT_MAX_TOTAL_TOKENS: '1', AGENT_USER_PER_MINUTE: '1', AGENT_PER_MINUTE: '2' });
  assert.equal(offline.cost, undefined);
  assert.equal(offline.maxTotalTokens, undefined);
  const enter = gate(offline);
  for (let i = 0; i < 2; i++) await enter(async () => true, actor.id);
  await assert.rejects(enter(async () => true, actor.id), { code: 'BUSY' });
  const defaults = configuredLimits('member', { MODEL_MODE: 'live' });
  assert.deepEqual(defaults.perUser, { perMinute: 20, concurrency: 3 });
  assert.equal(defaults.cost, undefined);
  assert.equal(defaults.maxTotalTokens, undefined);
  const env = { MODEL_MODE: 'live', AGENT_MAX_TOTAL_TOKENS: '12000', AGENT_DAILY_COST: '50',
    AGENT_INPUT_PER_MILLION: '0.1', AGENT_OUTPUT_PER_MILLION: '0.2', AGENT_MAX_COST: '0.7',
    AGENT_BUDGET_TIME_ZONE: 'Asia/Shanghai', AGENT_WARN_PERCENT: '75', AGENT_USER_PER_MINUTE: '22' };
  const live = configuredLimits('member', env);
  assert.deepEqual(live.perUser, { perMinute: 22, concurrency: 3 });
  assert.equal(live.maxTotalTokens, 12000);
  assert.equal(live.cost?.maxDailyCost, 50);
  assert.equal(live.cost?.maxCost, 0.7);
  assert.equal(live.cost?.warnPercent, 75);
  for (const change of [{ AGENT_INPUT_PER_MILLION: '' }, { AGENT_OUTPUT_PER_MILLION: '-1' },
    { AGENT_WARN_PERCENT: '101' }, { AGENT_BUDGET_TIME_ZONE: 'invalid' }, { AGENT_MAX_COST: '0' },
    { AGENT_MAX_TOTAL_TOKENS: '1.5' }, { AGENT_PER_MINUTE: '0' }, { AGENT_DAILY_COST: 'oops' }])
    assert.throws(() => configuredLimits('member', { ...env, ...change }), { code: 'INVALID_CONFIG' });
});

test('跨日自动恢复，按项目隔离，预警仅一次，重复请求和审批不再次扣费', async t => {
  let at = Date.parse('2026-01-01T15:59:00Z');
  const events: ProtectionEvent[] = [];
  const storage = memoryStore();
  t.after(storage.close);
  const open = (project: string) => {
    const app = createRuntime({ project, model, storage, now: () => at, limits: { cost },
      onProtection: e => events.push(e) });
    app.register(spec);
    app.register({ ...spec, id: 'approval', action: {
      name: 'save', current: () => true, authorize: () => true, async execute() { return { ok: true }; },
    } });
    return app;
  };
  const app = open('first');
  const pending = await app.start('approval', input, options('pending'));
  for (let i = 0; i < 4; i++) {
    const task = await app.start(spec.id, input, options(String(i)));
    assert.equal(task.status, 'succeeded', task.error);
    assert.equal(task.usage?.estimatedCost, 0.000004);
  }
  assert.deepEqual(events.map(e => e.kind), ['daily_warning', 'daily_limit']);
  assert.equal((await app.start('approval', input, options('pending'))).id, pending.id);
  assert.equal((await app.decide(pending.id, { actor: other, approve: true, revision: pending.revision })).status,
    'succeeded');
  const blocked = await app.start(spec.id, input, { ...options('more'), actor: other });
  assert.equal(blocked.error, 'BUDGET_EXCEEDED');
  assert.equal(blocked.metrics?.calls, 0);
  assert.equal(blocked.trace?.at(-1)?.error, 'BUDGET_EXCEEDED');
  assert.equal(events.filter(e => e.kind === 'daily_blocked').length, 1);
  assert.match(JSON.stringify(events), /2026-01-01/);
  assert.doesNotMatch(JSON.stringify(events), /private-/);
  assert.equal((await open('second').start(spec.id, input, options('one'))).status, 'succeeded');
  at += 60_000;
  assert.equal((await app.start(spec.id, input, options('tomorrow'))).status, 'succeeded');
});

test('每轮按增量计费，已返回的无效结果和单任务超支同样计入项目', async t => {
  for (const mode of ['invalid', 'task', 'react']) {
    let calls = 0;
    const app = createRuntime({ project: 'one', model: { name: 'fixture', async generate() {
      calls++;
      const value = mode === 'invalid' ? {} : mode === 'task' ? input :
        calls === 1 ? { plan: ['查询'], next: { tool: 'read', input } } : { plan: [], next: { finish: input } };
      return { value, usage };
    } }, limits: { cost: { ...cost, maxDailyCost: mode === 'react' ? 0.000008 : 0.000004 },
      ...(mode === 'task' && { maxTotalTokens: 2 }) } });
    t.after(app.close);
    app.register({ ...spec, planning: mode === 'react' ? { tools: [{
      name: 'read', authorize: () => true, description: 'lookup', input: schema, output: schema, read: async () => input,
    }] } : undefined });
    const first = await app.start(spec.id, input, options('1'));
    assert.equal(first.error, mode === 'invalid' ? 'INVALID_OUTPUT' : mode === 'task' ? 'BUDGET_EXCEEDED' : undefined);
    assert.equal((await app.start(spec.id, input, options('2'))).error, 'BUDGET_EXCEEDED');
    assert.equal(calls, mode === 'react' ? 2 : 1);
  }
});

test('知识库入库、查询、重排、记忆向量及生成共用额度，达到上限仍可做本机检索', async t => {
  const events: ProtectionEvent[] = [];
  let embeddings = 0;
  const vector = { id: 'vector', async embed(texts: string[]) {
    embeddings++;
    return { vectors: texts.map(() => [1]), inputTokens: 1 };
  } };
  const app = createRuntime({ project: 'one', model, limits: { cost: { ...cost, maxDailyCost: 0.000008 } },
    onProtection: e => events.push(e) });
  t.after(app.close);
  const rag = { query: () => '测试', authorizeRead: () => true, authorizeWrite: () => true };
  app.register({ ...spec, id: 'remote', rag: { ...rag, embeddings: vector, reranker: {
    async rerank() { return { results: [{ index: 0, score: 1 }], inputTokens: 1 }; },
  } } });
  app.register({ ...spec, id: 'local', rag: { ...rag, reranker: localReranker } });
  app.register({ ...spec, memory: { keys: ['format'], retrieval: { query: () => 'test', embeddings: vector } } });
  const doc = { id: 'one', title: '测试', text: '测试内容' };
  await app.knowledge.upsert('remote', doc, { actor });
  await app.knowledge.search('remote', '测试', { actor });
  await app.remember(spec.id, { actor, key: 'format', value: 'short' });
  const task = await app.start(spec.id, input, options('1'));
  assert.equal(task.status, 'succeeded');
  assert.equal(task.usage?.inputTokens, 3);
  assert.equal(embeddings, 3);
  assert.equal(events[0]?.kind, 'daily_limit');
  await assert.rejects(app.knowledge.upsert('remote', doc, { actor }), { code: 'BUDGET_EXCEEDED' });
  await assert.rejects(app.knowledge.search('remote', '测试', { actor }), { code: 'BUDGET_EXCEEDED' });
  assert.equal(embeddings, 3);
  await app.knowledge.upsert('local', doc, { actor });
  assert.equal((await app.knowledge.search('local', '测试', { actor })).length, 1);
});

test('读取日额度时撤权，生成、入库向量和重排均在外发前停止', async t => {
  let authorized = true, calls = 0;
  const allow = () => authorized;
  const app = createRuntime({ project: 'permissions', limits: { cost },
    spendStore: { async total() { authorized = false; return 0n; }, async add() { return 0n; } },
    model: { name: 'fixture', async generate() { calls++; return { value: input, usage }; } } });
  t.after(app.close);
  const rag = { authorizeRead: allow, authorizeWrite: allow, query: () => '查询' };
  app.register({ ...spec, authorize: allow });
  app.register({ ...spec, id: 'vector', rag: { ...rag, embeddings: {
    id: 'one', async embed() { calls++; return { vectors: [[1]], inputTokens: 1 }; },
  } } });
  app.register({ ...spec, id: 'rank', rag: { ...rag, reranker: {
    async rerank() { calls++; return { results: [{ index: 0, score: 1 }], inputTokens: 1 }; },
  } } });
  assert.equal((await app.start(spec.id, input, options('1'))).error, 'FORBIDDEN');
  const doc = { id: 'one', title: '查询', text: '查询内容' };
  authorized = true;
  await assert.rejects(app.knowledge.upsert('vector', doc, { actor }), { code: 'FORBIDDEN' });
  authorized = true;
  await app.knowledge.upsert('rank', doc, { actor });
  await assert.rejects(app.knowledge.search('rank', '查询', { actor }), { code: 'FORBIDDEN' });
  assert.equal(calls, 0);
});

test('向量和重排适配器收到无效结果，仅将可确认的用量计入日额度', async t => {
  const app = createRuntime({ project: 'rejected', model, limits: { cost } });
  t.after(app.close);
  const rag = { authorizeRead: () => true, authorizeWrite: () => true, query: () => '查询' };
  const config = { apiKey: 'test-only', model: 'fixture' };
  const embeddings = createEmbeddingModel({ ...config, fetch: async () =>
    Response.json({ usage: { prompt_tokens: 12 }, data: [] }) });
  const reranker = createReranker({ ...config, fetch: async () =>
    Response.json({ usage: { total_tokens: 8 }, results: null }) });
  app.register(spec);
  app.register({ ...spec, id: 'vector', rag: { ...rag, embeddings } });
  app.register({ ...spec, id: 'rank', rag: { ...rag, reranker } });
  const doc = { id: 'one', title: '查询', text: '查询内容' };
  await assert.rejects(app.knowledge.upsert('vector', doc, { actor }), { code: 'INVALID_OUTPUT' });
  await app.knowledge.upsert('rank', doc, { actor });
  await assert.rejects(app.knowledge.search('rank', '查询', { actor }), { code: 'INVALID_OUTPUT' });
  assert.equal((await app.start(spec.id, input, options('1'))).error, 'BUDGET_EXCEEDED');
});

test('缺少用量或账本异常时安全停止，不向事件及任务传递原文', async t => {
  for (const mode of ['missing', 'store']) {
    const events: ProtectionEvent[] = [];
    const unavailable = async () => { throw new Error('private-store'); };
    const app = createRuntime({ project: 'one', limits: { cost }, onProtection: e => events.push(e),
      spendStore: mode === 'store' ? { total: unavailable, add: unavailable } : undefined,
      model: { name: 'test', generate: async () => ({ value: input }) } });
    t.after(app.close);
    app.register(spec);
    const task = await app.start(spec.id, input, options('test'));
    assert.equal(task.error, mode === 'missing' ? 'BUDGET_EXCEEDED' : 'INTERNAL_ERROR');
    assert.equal(task.metrics?.calls, mode === 'missing' ? 1 : 0);
    assert.equal(events[0]?.kind, mode === 'missing' ? 'usage_missing' : 'accounting_error');
    assert.equal(task.result, undefined);
    assert.doesNotMatch(JSON.stringify(events), /private/);
  }
});

const url = process.env.TEST_DATABASE_URL;
for (const db of ['SQLite', 'PostgreSQL']) {
  test(db + ' 并发记账不丢增量，重启后沿用项目日额度', {
    skip: db === 'PostgreSQL' && !url && '需要专用 TEST_DATABASE_URL',
  }, async t => {
    const project = 'guard-' + randomUUID();
    const dir = mkdtempSync(join(tmpdir(), 'agent-kit-limit-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    if (db === 'PostgreSQL') t.after(async () => {
      const pool = new Pool({ connectionString: url });
      try {
        await pool.query('DELETE FROM agent_kit_spend WHERE project=$1', [project]);
        await pool.query('DELETE FROM agent_kit_tasks WHERE project=$1', [project]);
      } finally { await pool.end(); }
    });
    const open = async () => {
      const storage = db === 'PostgreSQL' ? await postgresStore(url!) : sqliteStore(dir);
      const app = createRuntime({ project, model, storage, limits: { cost: { ...cost, maxDailyCost: 0.000008 } } });
      app.register(spec);
      return app;
    };
    const a = await open(), b = await open();
    try {
      const results = await Promise.all([a.start(spec.id, input, options('1')), b.start(spec.id, input, options('2'))]);
      assert.ok(results.every(t => t.status === 'succeeded'));
    } finally { await Promise.all([a.close(), b.close()]); }
    const after = await open();
    try {
      const task = await after.start(spec.id, input, options('3'));
      assert.equal(task.metrics?.calls, 0);
      assert.equal(task.error, 'BUDGET_EXCEEDED');
    } finally { await after.close(); }
  });
}
