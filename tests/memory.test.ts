import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Pool } from 'pg';
import { z } from 'zod';
import {
  createChannelRouter, createRuntime, defineAgent, fakeModel, memoryStore, openChannelStore,
  postgresStore, sqliteStore, textRoute, type MemoryContext,
} from '../src/index.js';

const actor = { id: 'member', roles: ['run'] };
const other = { id: 'other', roles: ['run'] };
const reviewer = { id: 'lead', roles: ['review'] };
const opts = { actor, sessionId: 'chat' };
const fact = { key: 'format', value: 'private-preference' };
const empty = { facts: [], history: [] };
const text = z.strictObject({ text: z.string() });
const spec = defineAgent({
  id: 'notes', version: '1', system: '整理文本', input: text, output: text,
  authorize: who => who.roles.includes('run'),
  memory: { keys: ['format', 'language'], maxTurns: 2, ttlMs: 5000, sessionTtlMs: 500,
    summarize: (_, result) => result.text },
});
const echo = fakeModel(({ input }) => (input as { input: unknown }).input);

test('偏好按项目、版本、Agent、成员和渠道隔离，跨会话可用，历史仅限当前会话', async t => {
  const storage = memoryStore();
  t.after(storage.close);
  const app = createRuntime({ storage, project: 'one', model: echo });
  const second = createRuntime({ storage, project: 'two', model: echo });
  for (const runtime of [app, second]) runtime.register(spec);
  app.register({ ...spec, id: 'else' });
  await app.remember(spec.id, { actor, ...fact });
  const task = await app.start(spec.id, { text: 'first' }, { ...opts, requestKey: '1' });
  assert.equal(task.status, 'succeeded');
  assert.deepEqual(await app.recall(spec.id, opts), { facts: [fact], history: ['first'] });
  assert.deepEqual(await app.recall(spec.id, { actor, sessionId: 'other' }), { facts: [fact], history: [] });
  assert.deepEqual(await app.recall(spec.id, { actor: other, sessionId: 'chat' }), empty);
  assert.deepEqual(await app.recall(spec.id, { ...opts, memoryScope: 'group' }), empty);
  assert.deepEqual(await app.recall('else', opts), empty);
  assert.deepEqual(await second.recall(spec.id, opts), empty);
  await assert.rejects(app.start(spec.id, { text: 'first' }, { ...opts, sessionId: 'new', requestKey: '1' }),
    { code: 'CONFLICT' });
  app.register({ ...spec, version: '2' });
  assert.deepEqual(await app.recall(spec.id, opts), empty);
});

test('未启用记忆、非法配置、未授权、未知键、错误清除目标和超长内容均被拦截', async t => {
  const app = createRuntime({ project: 'one', model: echo });
  t.after(app.close);
  for (const memory of [{}, { keys: ['x', 'x'] }, { keys: ['a'], maxBytes: 10 }, { ...spec.memory, ttlMs: -1 },
    { ...spec.memory, maxTurns: 0 }, { ...spec.memory, sessionTtlMs: 0 }])
    assert.throws(() => app.register({ ...spec, memory }), { code: 'INVALID_CONFIG' });
  app.register({ ...spec, id: 'plain', memory: undefined });
  app.register(spec);
  await assert.rejects(app.remember('plain', { actor, ...fact }), { code: 'INVALID_CONFIG' });
  await assert.rejects(app.remember(spec.id, { actor, ...fact, key: 'password' }), { code: 'INVALID_INPUT' });
  await assert.rejects(app.remember(spec.id, { actor, ...fact, value: '中'.repeat(700) }), { code: 'INVALID_INPUT' });
  await assert.rejects(app.recall(spec.id, { actor, sessionId: '' }), { code: 'INVALID_INPUT' });
  await assert.rejects(app.forget(spec.id, { actor } as never), { code: 'INVALID_INPUT' });
  for (const denied of [{ ...actor, roles: [] }, reviewer]) {
    await assert.rejects(app.recall(spec.id, { actor: denied }), { code: 'FORBIDDEN' });
    await assert.rejects(app.remember(spec.id, { actor: denied, ...fact }), { code: 'FORBIDDEN' });
    await assert.rejects(app.forget(spec.id, { actor: denied, all: true }), { code: 'FORBIDDEN' });
  }
});

test('限制轮数、UTF-8 字节数、TTL、更新和清除，原文与偏好不进状态事件', async t => {
  const events: unknown[] = [];
  const requests: MemoryContext[] = [];
  let now = 1000;
  const app = createRuntime({ project: 'one', now: () => now, onEvent: e => events.push(e),
    model: fakeModel(({ input, system }) => {
      const data = input as { input: { text: string }; memory: MemoryContext };
      requests.push(data.memory);
      if (system.includes('private-')) throw new Error();
      return { text: data.input.text.slice(8) };
    }) });
  t.after(app.close);
  app.register({ ...spec, memory: { ...spec.memory, maxBytes: 96 } });
  const run = (value: string) => app.start(spec.id, { text: 'private-' + value }, { ...opts, requestKey: value });
  await app.remember(spec.id, { ...fact, actor, value: 'old' });
  await app.remember(spec.id, { ...fact, actor });
  await run('a');
  await run('b');
  await run('b');
  await run('c');
  assert.deepEqual(requests[2], { facts: [fact], history: ['a', 'b'] });
  assert.deepEqual((await app.recall(spec.id, opts)).history, ['b', 'c']);
  await app.remember(spec.id, { actor, key: 'language', value: '汉'.repeat(10) });
  await run('d');
  assert.equal(requests.length, 4);
  assert.deepEqual(requests[3], { history: [], facts: [{ key: 'language', value: '汉'.repeat(10) }] });
  assert.ok(requests.every(item => Buffer.byteLength(JSON.stringify(item)) <= 96));
  assert.doesNotMatch(JSON.stringify(events), /private-|汉/);
  await app.forget(spec.id, { actor, key: 'language' });
  assert.deepEqual(await app.recall(spec.id, opts), { facts: [fact], history: ['c', 'd'] });
  await app.forget(spec.id, opts);
  assert.deepEqual(await app.recall(spec.id, opts), { facts: [fact], history: [] });
  await run('e');
  now += 500;
  assert.deepEqual(await app.recall(spec.id, opts), { facts: [fact], history: [] });
  now += 4500;
  assert.deepEqual(await app.recall(spec.id, opts), empty);
  await app.pruneMemory();
  now = 1000;
  assert.deepEqual(await app.recall(spec.id, opts), empty);
});

test('超大摘要、业务校验失败和取消的任务不能影响下次生成', async t => {
  const app = createRuntime({ project: 'one', model: echo });
  t.after(app.close);
  app.register({ ...spec, validate: out => out.text !== 'deny' });
  for (const [value, error] of [['deny', 'INVALID_OUTPUT'], ['中'.repeat(700), 'INVALID_OUTPUT'], ['cancel', 'CANCELLED']] as const) {
    const task = await app.start(spec.id, { text: value }, { ...opts, requestKey: error + value.length,
      signal: value === 'cancel' ? AbortSignal.abort() : undefined });
    assert.equal(task.error, error);
  }
  assert.deepEqual(await app.recall(spec.id, opts), empty);
});

const url = process.env.TEST_DATABASE_URL;
for (const db of ['SQLite', 'PostgreSQL']) {
  test(db + ' 重启后保留偏好，ReAct 审批通过后才召回摘要，不重放生成和工具', {
    skip: db === 'PostgreSQL' && !url && '需要专用 TEST_DATABASE_URL',
  }, async t => {
    const project = 'memory-' + randomUUID();
    const directory = mkdtempSync(join(tmpdir(), 'kit-context-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const open = () => db === 'PostgreSQL' ? postgresStore(url!) : sqliteStore(directory);
    if (db === 'PostgreSQL') t.after(async () => {
      const store = await open();
      const pool = new Pool({ connectionString: url });
      try {
        for (const task of await store.ledger.list(project)) await store.saver.deleteThread(project + '/' + task.id);
        await pool.query('DELETE FROM agent_kit_memory WHERE project = $1', [project]);
        await pool.query('DELETE FROM agent_kit_tasks WHERE project = $1', [project]);
      } finally { await Promise.all([store.close(), pool.end()]); }
    });
    let calls = 0, reads = 0, writes = 0;
    const review = defineAgent({ ...spec, planning: { tools: [{
      name: 'fetch', description: '获取资料', input: text, output: text, authorize: () => true,
      async read() { reads++; return { text: 'private-source' }; },
    }] }, action: {
      name: 'save', authorize: who => who.id === reviewer.id, current: () => true,
      async execute() { writes++; return { saved: true }; },
    } });
    const model = fakeModel(({ input }) => {
      calls++;
      const data = input as { input: { text: string }; observations: unknown[]; memory: MemoryContext };
      assert.deepEqual(data.memory, { facts: [fact], history: [] });
      return data.observations.length ? { plan: [], next: { finish: data.input } }
        : { plan: ['查资料'], next: { tool: 'fetch', input: data.input } };
    });
    const start = async () => {
      const app = createRuntime({ project, model, storage: await open() });
      app.register(review);
      return app;
    };
    const first = await start();
    try { await first.remember(spec.id, { actor, ...fact }); } finally { await first.close(); }
    const second = await start();
    const pending = [];
    try {
      for (const key of ['deny', 'approve']) {
        const task = await second.start(spec.id, { text: key }, { ...opts, requestKey: key });
        assert.equal(task.status, 'waiting', task.error);
        pending.push(task);
        assert.doesNotMatch(JSON.stringify(task), /private-/);
      }
      assert.deepEqual((await second.recall(spec.id, opts)).history, []);
    } finally { await second.close(); }
    const third = await start();
    try {
      for (const task of pending) {
        const approve = task.requestKey === 'approve';
        const decision = { actor: reviewer, approve, revision: task.revision };
        const done = await third.decide(task.id, decision);
        assert.equal(done.status, approve ? 'succeeded' : 'rejected');
        assert.deepEqual((await third.recall(spec.id, opts)).history, approve ? ['approve'] : []);
        await assert.rejects(third.decide(task.id, decision), { code: 'CONFLICT' });
      }
      assert.deepEqual([calls, reads, writes], [4, 2, 1]);
      await third.forget(spec.id, { actor, all: true });
      assert.deepEqual(await third.recall(spec.id, opts), empty);
    } finally { await third.close(); }
  });
}

test('渠道内同成员的私聊、不同群和 /reset 后的短期上下文隔离，偏好只留在对应渠道', async t => {
  const inputs: MemoryContext[] = [];
  const app = createRuntime({ project: 'one', model: fakeModel(({ input }) => {
    const data = input as { input: unknown; memory: MemoryContext };
    inputs.push(data.memory);
    return data.input;
  }) });
  t.after(app.close);
  app.register(spec);
  await app.remember(spec.id, { actor, ...fact });
  const store = await openChannelStore();
  t.after(store.close);
  const route = textRoute({ defaultAgent: spec.id });
  const router = createChannelRouter({
    project: 'one', channel: 'wecom', account: 'bot', runtime: app, store, allowGroup: () => true,
    identify: () => actor, async send() {},
    async route(request) {
      if (request.text === 'first') await app.remember(spec.id, { actor, memoryScope: request.memoryScope, ...fact });
      return route(request);
    },
  });
  for (const [text, group] of [['first'], ['group1', 'room1'], ['group2', 'room2'], ['again'], ['/reset'], ['new']] as const) {
    await router.enqueue({ kind: 'text', user: 'alice', id: text, text, group });
    await router.drain();
  }
  const privateData = { facts: [fact], history: [] };
  assert.deepEqual(inputs, [privateData, empty, empty, { ...privateData, history: ['first'] }, privateData]);
});
