import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Pool } from 'pg';
import { z } from 'zod';
import {
  createChannelRouter, createChatModel, createEmbeddingModel, createRuntime, defineAgent, defineTool, fakeModel,
  memoryStore, openChannelStore, postgresStore, sqliteStore, textRoute,
  type Actor, type Delivery, type EmbeddingModel, type Model, type RagOptions,
} from '../src/index.js';

const actor = { id: 'member', roles: ['read'] };
const editor = { id: 'editor', roles: ['edit'] };
const reviewer = { id: 'lead', roles: ['read', 'review'] };
const opts = { actor, requestKey: 'ask', sessionId: 'room' };
const doc = { id: 'staff', title: '出勤规则', text: '🗓 休假申请须提前三天提交。\n原文不记入日志。' };
const secret = { id: 'restricted', title: 'private-title', text: '休假申请须提前七天提交。private-text' };
const question = { text: '休假申请' };
const quote = '提前三天';
const result = { answer: '三天' };
const grounded = { result, citations: [{ ref: 1, quote }] };
const rag: RagOptions<{ text: string }> = {
  query: input => input.text,
  authorizeRead: (who, id) => who.roles.includes('read') && (id !== 'restricted' || who.roles.includes('special')),
  authorizeWrite: who => who.roles.includes('edit'),
};
const spec = defineAgent({
  id: 'handbook', version: '1', system: '根据资料回答',
  input: z.strictObject({ text: z.string() }), output: z.strictObject({ answer: z.string() }),
  authorize: who => who.roles.includes('read'), rag,
});

function fixture(t: TestContext, model: Model = fakeModel(() => grounded),
  options: Partial<Parameters<typeof createRuntime>[0]> = {}) {
  const app = createRuntime({ project: 'company', model, ...options });
  t.after(app.close);
  return app;
}

test('严格校验配置、身份与文档，知识库写入权和发起权独立', async t => {
  const app = fixture(t);
  for (const change of [
    { query: undefined! }, { authorizeRead: false as never }, { authorizeWrite: undefined! },
    { chunkSize: 32, overlap: 32 }, { topK: 0 }, { maxBytes: 2 }, { minScore: -1 }, { embeddings: {} as never },
  ]) assert.throws(() => app.register({ ...spec, rag: { ...rag, ...change } }), { code: 'INVALID_CONFIG' });
  app.register(spec);
  app.register({ ...spec, id: 'plain', rag: undefined });
  const kb = app.knowledge;
  await assert.rejects(kb.upsert('plain', doc, { actor: editor }), { code: 'INVALID_CONFIG' });
  await assert.rejects(kb.upsert(spec.id, doc, { actor }), { code: 'FORBIDDEN' });
  await assert.rejects(kb.remove(spec.id, doc.id, { actor }), { code: 'FORBIDDEN' });
  await assert.rejects(kb.search(spec.id, '休假', { actor: editor }), { code: 'FORBIDDEN' });
  await assert.rejects(kb.search(spec.id, ' ', { actor }), { code: 'INVALID_INPUT' });
  for (const change of [{ id: 'bad id' }, { text: ' ' }, { text: '汉'.repeat(90_000) }, { role: 'admin' }])
    await assert.rejects(kb.upsert(spec.id, { ...doc, ...change }, { actor: editor }), { code: 'INVALID_INPUT' });
  assert.deepEqual(await kb.search(spec.id, '休假', { actor }), []);
});

test('入模前按权限过滤，校验引用原文和 UTF-16 位置，重复事件不重查，撤权后不能查看', async t => {
  const requests: unknown[] = [], events: unknown[] = [];
  let allowed = true;
  const app = fixture(t, fakeModel(request => {
    requests.push(request.input);
    return grounded;
  }), { onEvent: event => events.push(event) });
  app.register({ ...spec, rag: { ...rag, authorizeRead: (who, key) => allowed && rag.authorizeRead(who, key) },
    memory: { summarize: (_, out) => out.answer },
    validate: (output, _input, _source, _observations, evidence) => evidence[0]?.quote.includes(output.answer) === true });
  const kb = app.knowledge;
  await kb.upsert(spec.id, secret, { actor: editor });
  const miss = await app.start(spec.id, question, { ...opts, requestKey: 'no' });
  assert.equal(miss.error, 'NO_EVIDENCE');
  assert.equal(miss.metrics?.calls, 0);
  const { revision } = await kb.upsert(spec.id, doc, { actor: editor });
  const task = await app.start(spec.id, question, opts);
  assert.equal(task.status, 'succeeded', task.error);
  assert.deepEqual(task.result, result);
  assert.equal(task.metrics?.reads, 1);
  assert.deepEqual(task.sources, [{ documentId: doc.id, revision }]);
  assert.deepEqual((await app.start(spec.id, question, opts)).id, task.id);
  assert.equal(requests.length, 1);
  assert.doesNotMatch(JSON.stringify(requests), /private-|restricted|revision|roles/);
  assert.doesNotMatch(JSON.stringify(events), /出勤|休假|提前|staff|citations/);
  assert.doesNotMatch(JSON.stringify(task), /提前三天|原文不记入日志/);
  const [citation] = task.citations!;
  assert.ok(citation);
  assert.equal(doc.text.slice(citation.start, citation.end), quote);
  assert.deepEqual(await kb.evidence(task.id, actor), [{ ...citation, quote }]);
  await assert.rejects(kb.evidence(task.id, { ...actor, id: 'another' }), { code: 'FORBIDDEN' });
  assert.deepEqual((await app.recall(spec.id, opts)).history, ['三天']);
  allowed = false;
  await assert.rejects(app.get(task.id, actor), { code: 'FORBIDDEN' });
  await assert.rejects(kb.evidence(task.id, actor), { code: 'FORBIDDEN' });
  assert.deepEqual((await app.recall(spec.id, opts)).history, []);
  assert.deepEqual(await kb.search(spec.id, '休假', opts), []);
});

test('中英文排序、分块重叠与 topK，替换和删除同步失效，隔离项目、Agent 和版本', async t => {
  const storage = memoryStore();
  t.after(storage.close);
  const open = (project: string) => createRuntime({ project, storage, model: fakeModel(() => grounded) });
  const app = open('alpha');
  const other = open('beta');
  const config = { ...spec, rag: { ...rag, chunkSize: 32, overlap: 8, topK: 1 } };
  app.register(config);
  other.register(config);
  app.register({ ...config, id: 'other' });
  const kb = app.knowledge;
  const text = '🚗'.repeat(29) + '差旅报销制度 TRAVEL reimbursement。' + '其他'.repeat(20);
  const indexed = await kb.upsert(spec.id, { ...doc, text }, { actor: editor });
  assert.ok(indexed.chunks > 1);
  await kb.upsert(spec.id, { ...doc, id: 'other', text: '年度 travel 日历' }, { actor: editor });
  const hits = await kb.search(spec.id, '差旅报销 travel REIMBURSEMENT', opts);
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.documentId, doc.id);
  assert.match(hits[0]!.text, /差旅报销制度/);
  assert.equal(hits[0]!.text, text.slice(hits[0]!.start, hits[0]!.start + hits[0]!.text.length));
  assert.equal(hits[0]!.text.isWellFormed(), true);
  assert.deepEqual(await other.knowledge.search(spec.id, '差旅', opts), []);
  assert.deepEqual(await kb.search('other', '差旅', opts), []);
  const updated = await kb.upsert(spec.id, doc, { actor: editor });
  assert.notEqual(updated.revision, indexed.revision);
  assert.deepEqual(await kb.search(spec.id, '差旅', opts), []);
  assert.ok((await kb.search(spec.id, '休假', opts)).length);
  assert.equal(await kb.remove(spec.id, doc.id, { actor: editor }), true);
  assert.equal(await kb.remove(spec.id, doc.id, { actor: editor }), false);
  assert.deepEqual(await kb.search(spec.id, '休假', opts), []);
  app.register({ ...config, version: '2' });
  assert.deepEqual(await kb.search(spec.id, 'travel', opts), []);
});

test('伪造、缺失、重复和引用裁剪掉的片段均失败，超出预算不会发送残缺原文', async t => {
  for (const citations of [[], [{ ref: 1, quote: '编造' }], [{ ref: 2, quote }], [...grounded.citations, ...grounded.citations]]) {
    let length = 0;
    const app = fixture(t, fakeModel(({ input }) => {
      length = (input as { knowledge: unknown[] }).knowledge.length;
      return { result, citations };
    }));
    app.register({ ...spec, rag: { ...rag, maxBytes: 150 } });
    for (const id of ['a', 'b']) await app.knowledge.upsert(spec.id, { ...doc, id }, { actor: editor });
    const task = await app.start(spec.id, question, opts);
    assert.equal(length, 1);
    assert.equal(task.error, 'INVALID_OUTPUT');
    assert.equal(task.citations, undefined);
  }
  for (const limits of [{ maxInputBytes: 80 }, { maxSteps: 1 }]) {
    const app = fixture(t, undefined, { limits });
    app.register(spec);
    await app.knowledge.upsert(spec.id, doc, { actor: editor });
    const task = await app.start(spec.id, question, opts);
    assert.equal(task.error, 'BUDGET_EXCEEDED');
    assert.equal(task.metrics?.calls, 0);
  }
});

test('命中主题但证据不足时允许明确拒答，不生成待审动作或会话摘要', async t => {
  const app = fixture(t, fakeModel(() => ({ result: null, citations: [] })));
  app.register({ ...spec, memory: { summarize: () => '不能保存' }, action: {
    name: 'write', authorize: () => true, current: () => true, execute: async () => assert.fail(),
  } });
  await app.knowledge.upsert(spec.id, doc, { actor: editor });
  const task = await app.start(spec.id, { text: '休假申请需要谁审批？' }, opts);
  assert.equal(task.error, 'NO_EVIDENCE');
  assert.equal(task.metrics?.calls, 1);
  assert.equal(task.result, undefined);
  assert.deepEqual((await app.recall(spec.id, opts)).history, []);
});

test('可用向量召回没有共同词的资料，合并查询用量，失败更新不会破坏旧索引', async t => {
  let broken = false;
  const embeddings: EmbeddingModel = { id: 'fixture', async embed(texts) {
    if (broken) throw new Error('private-error');
    return { vectors: texts.map(text => text.includes('会议') ? [1, 0] : [0, 2]), inputTokens: 7 };
  } };
  const app = fixture(t, { name: 'fixture', async generate() {
    return { value: grounded, usage: { inputTokens: 10, outputTokens: 2 } };
  } }, { limits: { maxTotalTokens: 20 } });
  app.register({ ...spec, rag: { ...rag, embeddings } });
  const kb = app.knowledge;
  const first = await kb.upsert(spec.id, doc, { actor: editor });
  await kb.upsert(spec.id, { ...doc, id: 'meet', text: '会议室' }, { actor: editor });
  const task = await app.start(spec.id, { text: 'annual leave' }, opts);
  assert.equal(task.status, 'succeeded', task.error);
  assert.deepEqual(task.sources, [{ documentId: doc.id, revision: first.revision }]);
  assert.deepEqual(task.usage, { inputTokens: 17, outputTokens: 2 });
  broken = true;
  await assert.rejects(kb.upsert(spec.id, { ...doc, text: '替换' }, { actor: editor }), { message: 'MODEL_ERROR' });
  broken = false;
  assert.equal((await kb.search(spec.id, 'vacation', opts))[0]?.revision, first.revision);
  assert.equal((await kb.evidence(task.id, actor))[0]?.quote, quote);
});

test('向量非法或维度不一致被拒绝，缺失用量、总量耗尽和超时不生成', async t => {
  for (const mode of ['invalid', 'dimensions', 'missing', 'limit', 'timeout']) {
    const embeddings: EmbeddingModel = { id: 'embedding', async embed(texts, signal) {
      if (texts[0] === doc.text) return { vectors: [[1, 0]] };
      if (mode === 'timeout') return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('private-error')), { once: true });
      });
      return { vectors: [mode === 'dimensions' ? [1] : mode === 'invalid' ? [0, 0] : [1, 0]],
        inputTokens: mode === 'missing' ? undefined : mode === 'limit' ? 10 : 2 };
    } };
    const app = fixture(t, undefined, { limits: { maxTotalTokens: 10, timeoutMs: 100 } });
    app.register({ ...spec, rag: { ...rag, embeddings } });
    await app.knowledge.upsert(spec.id, doc, { actor: editor });
    const task = await app.start(spec.id, question, opts);
    assert.equal(task.metrics?.calls, 0);
    assert.equal(task.error, mode === 'dimensions' ? 'VERSION_CHANGED' : mode === 'timeout' ? 'TIMEOUT'
      : mode === 'invalid' ? 'INVALID_OUTPUT' : 'BUDGET_EXCEEDED');
  }
});

test('OpenAI 兼容向量请求按 index 排序并拒绝重复编号，生成请求包含原文和引用约束', async t => {
  let duplicate = false;
  const requests: unknown[] = [];
  const embeddings = createEmbeddingModel({
    baseURL: 'https://fixture.invalid/v1', model: 'embed', apiKey: 'fixture-key',
    async fetch(url, init) {
      requests.push([url, init?.redirect, JSON.parse(String(init?.body))]);
      return Response.json({ data: [{ index: duplicate ? 0 : 1, embedding: [2] }, { index: 0, embedding: [1] }],
        usage: { prompt_tokens: 4 } });
    },
  });
  const signal = new AbortController().signal;
  assert.deepEqual(await embeddings.embed(['a', 'b'], signal), { vectors: [[1], [2]], inputTokens: 4 });
  assert.deepEqual(requests, [['https://fixture.invalid/v1/embeddings', 'error',
    { model: 'embed', input: ['a', 'b'], encoding_format: 'float' }]]);
  duplicate = true;
  await assert.rejects(embeddings.embed(['a', 'b'], signal), { code: 'INVALID_OUTPUT' });
  assert.doesNotMatch(JSON.stringify(embeddings), /fixture-key/);
  let request = '';
  const app = fixture(t, createChatModel({ model: 'chat', apiKey: 'fixture-key', async fetch(_, init) {
    request = String(init?.body);
    return Response.json({ id: 'test', model: 'chat', object: 'chat.completion', choices: [
      { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(grounded) } },
    ] });
  } }));
  app.register(spec);
  await app.knowledge.upsert(spec.id, doc, { actor: editor });
  const task = await app.start(spec.id, question, opts);
  assert.equal(task.status, 'succeeded', task.error);
  const body = JSON.parse(request);
  assert.ok(body.response_format.json_schema.schema.properties.citations);
  assert.equal(JSON.parse(body.messages[1].content).knowledge[0].text, doc.text);
  assert.doesNotMatch(body.messages[0].content, /原文不记入日志/);
});

test('ReAct 复用一次检索，保留固定资料和只读观测，旧版本摘要不会送入新任务', async t => {
  const histories: string[][] = [];
  const app = fixture(t, fakeModel(({ input }) => {
    const data = input as { knowledge: { text: string }[]; source: string; observations: unknown[];
      memory: { history: string[] } };
    assert.equal(data.knowledge[0]?.text, doc.text);
    assert.equal(data.source, 'source');
    histories.push(data.memory.history);
    if (!data.observations.length) return { plan: ['核对'], next: { tool: 'check', input: question } };
    return { plan: [], next: { finish: grounded } };
  }));
  app.register({
    ...spec, memory: { summarize: (_, output) => output.answer },
    reader: { name: 'fixed', output: z.string(), read: async () => 'source' },
    planning: { tools: [defineTool({
      name: 'check', description: '核对流程', input: spec.input, output: z.boolean(),
      authorize: () => true, read: async () => true,
    })] },
    validate: (_, __, source, observations, evidence) => source === 'source' &&
      observations[0]?.output === true && evidence[0]?.quote === quote,
  });
  for (let i = 0; i < 3; i++) {
    if (i !== 1) await app.knowledge.upsert(spec.id, doc, { actor: editor });
    const task = await app.start(spec.id, question, { ...opts, requestKey: 'event' + i });
    assert.equal(task.status, 'succeeded', task.error);
    assert.equal(task.metrics?.calls, 2);
    assert.equal(task.metrics?.reads, 3);
    assert.deepEqual(task.result, result);
  }
  assert.deepEqual(histories, [[], [], ['三天'], ['三天'], [], []]);
  assert.deepEqual((await app.recall(spec.id, opts)).history, ['三天']);
  await app.knowledge.remove(spec.id, doc.id, { actor: editor });
  assert.deepEqual((await app.recall(spec.id, opts)).history, []);
});

test('生成期间更新或撤权，旧答案不会返回或进入下一次会话', async t => {
  for (const revoked of [true, false]) {
    let allowed = true;
    const app = fixture(t, fakeModel(async () => {
      if (revoked) allowed = false;
      else await app.knowledge.remove(spec.id, doc.id, { actor: editor });
      return grounded;
    }));
    app.register({ ...spec, rag: { ...rag, authorizeRead: () => allowed }, memory: { summarize: () => '不能保存' } });
    await app.knowledge.upsert(spec.id, doc, { actor: editor });
    const task = await app.start(spec.id, question, opts);
    assert.equal(task.error, revoked ? 'FORBIDDEN' : 'VERSION_CHANGED');
    assert.equal(task.result, undefined);
    assert.deepEqual((await app.recall(spec.id, opts)).history, []);
  }
});

test('群内提问只向有文档权限的发起人私聊返回答案和引用，无依据时不编造', async t => {
  const app = fixture(t);
  app.register(spec);
  await app.knowledge.upsert(spec.id, doc, { actor: editor });
  const sent: Delivery[] = [];
  const store = await openChannelStore();
  t.after(store.close);
  const router = createChannelRouter({
    project: 'company', channel: 'wecom', account: 'bot', runtime: app, store, allowGroup: () => true,
    identify: () => actor, async send(message) { sent.push(message); },
    route: textRoute({ defaultAgent: spec.id }),
  });
  for (const text of ['休假申请', '停车场']) {
    await router.enqueue({ id: text, kind: 'text', group: 'team', user: 'user', text });
    await router.drain();
  }
  assert.equal(sent.length, 2);
  assert.ok(sent[0]?.kind === 'text' && !sent[0].group && sent[0].user === 'user');
  assert.equal(JSON.parse(sent[0].text).citations[0].title, doc.title);
  assert.ok(sent[1]?.kind === 'text' && !sent[1].text.includes(doc.title) && sent[1].text.includes('没有找到'));
});

const url = process.env.TEST_DATABASE_URL;
for (const db of ['SQLite', 'PostgreSQL']) {
  test(db + ' 重启后保留索引和引文，审批恢复不重跑，更新或删除资料会拦截旧提案', {
    skip: db === 'PostgreSQL' && !url && '需要专用 TEST_DATABASE_URL',
  }, async t => {
    const project = 'rag-' + randomUUID();
    const directory = mkdtempSync(join(tmpdir(), 'kit-rag-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const storage = () => db === 'PostgreSQL' ? postgresStore(url!) : sqliteStore(directory);
    if (db === 'PostgreSQL') t.after(async () => {
      const store = await storage();
      const pool = new Pool({ connectionString: url });
      try {
        for (const task of await store.ledger.list(project)) await store.saver.deleteThread(project + '/' + task.id);
        await pool.query('DELETE FROM agent_kit_knowledge WHERE project=$1', [project]);
        await pool.query('DELETE FROM agent_kit_tasks WHERE project=$1', [project]);
      } finally { await Promise.all([store.close(), pool.end()]); }
    });
    let calls = 0, writes = 0;
    const model = fakeModel(() => { calls++; return grounded; });
    const action = {
      name: 'save', authorize: (user: Actor) => user.roles.includes('review'), current: () => true,
      async execute(data: unknown) { assert.deepEqual(data, result); writes++; return { saved: true }; },
    };
    async function open() {
      const app = createRuntime({ project, model, storage: await storage() });
      app.register({ ...spec, action });
      return app;
    }
    let app = await open();
    try {
      await app.knowledge.upsert(spec.id, doc, { actor: editor });
      await app.close();
      app = await open();
      for (const mode of ['same', 'update', 'delete']) {
        const task = await app.start(spec.id, question, { ...opts, requestKey: mode });
        assert.equal(task.status, 'waiting', task.error);
        await app.close();
        app = await open();
        await assert.rejects(app.get(task.id, { ...reviewer, roles: ['review'] }), { code: 'FORBIDDEN' });
        assert.equal((await app.knowledge.evidence(task.id, reviewer))[0]?.quote, quote);
        if (mode === 'update') await app.knowledge.upsert(spec.id, { ...doc, text: doc.text + '更新' }, { actor: editor });
        if (mode === 'delete') await app.knowledge.remove(spec.id, doc.id, { actor: editor });
        const done = await app.decide(task.id, { actor: reviewer, approve: true, revision: task.revision });
        assert.deepEqual(done.trace?.slice(0, task.trace!.length), task.trace);
        assert.deepEqual(done.trace?.slice(task.trace!.length).map(s => s.stage),
          mode === 'same' ? ['resume', 'precondition', 'execute'] : ['resume', 'precondition']);
        assert.equal(done.trace?.at(-1)?.error, done.error);
        if (mode === 'same') assert.equal(done.status, 'succeeded', done.error);
        else {
          assert.equal(done.error, 'STALE_ACTION');
          await assert.rejects(app.knowledge.evidence(task.id, actor), { code: 'VERSION_CHANGED' });
        }
      }
      assert.deepEqual([calls, writes], [3, 1]);
    } finally { await app.close(); }
  });
}

test('独立重排扩大候选池，仅发送授权片段，按编号映射引用并计量', async t => {
  const requests: string[][] = [];
  const { createReranker } = await import('../src/index.js');
  const reranker = createReranker({
    model: 'rank', apiKey: 'private-rerank', baseURL: 'https://example.invalid/v1',
    async fetch(url, init) {
      assert.equal(String(url), 'https://example.invalid/v1/rerank');
      assert.equal(init?.redirect, 'error');
      const { documents, query, top_n } = JSON.parse(String(init?.body));
      assert.equal(query, question.text);
      assert.equal(top_n, 2);
      requests.push(documents);
      return Response.json({ results: [{ index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: 0.1 }],
        usage: { total_tokens: 9 } });
    },
  });
  const app = fixture(t, { name: 'metered', async generate() {
    return { value: grounded, usage: { inputTokens: 7, outputTokens: 1 } };
  } });
  for (const extra of [{ candidateK: 2 }, { reranker, candidateK: 1, topK: 2 }, { reranker: {} as never }])
    assert.throws(() => app.register({ ...spec, rag: { ...rag, ...extra } }), { code: 'INVALID_CONFIG' });
  app.register({ ...spec, rag: { ...rag, topK: 1, candidateK: 2, reranker } });
  for (const d of [doc, secret, { id: 'a', title: '休假申请', text: '休假申请。' }])
    await app.knowledge.upsert(spec.id, d, { actor: editor });
  const listed = await app.knowledge.list(spec.id, opts);
  assert.deepEqual(listed.map(d => d.documentId), ['a', 'staff']);
  assert.doesNotMatch(JSON.stringify(listed), /三天|private/);
  await assert.rejects(app.knowledge.list(spec.id, { actor: editor }), { code: 'FORBIDDEN' });
  const task = await app.start(spec.id, question, opts);
  assert.equal(task.status, 'succeeded', task.error);
  assert.deepEqual(task.usage, { inputTokens: 16, outputTokens: 1 });
  assert.deepEqual(requests, [['休假申请\n休假申请。', doc.title + '\n' + doc.text]]);
  assert.deepEqual(task.sources?.map(s => s.documentId), ['staff']);
  assert.deepEqual(task.trace?.map(s => s.stage), ['retrieve', 'rerank', 'model', 'validate', 'sources']);
  assert.equal(task.trace?.[1]?.count, 2);
  assert.doesNotMatch(JSON.stringify(task.trace), /出勤|休假|三天|private|staff/);
});

test('重排异常、无效编号、超时、撤权、超支和资料更新均停止生成', async t => {
  for (const mode of ['error', 'duplicate', 'nan', 'short', 'bounds', 'revoke', 'remove', 'timeout', 'budget']) {
    let canRead = true;
    const app = fixture(t, undefined, { limits: { timeoutMs: mode === 'timeout' ? 80 : 1000, maxTotalTokens: 1000 } });
    app.register({ ...spec, rag: { ...rag, authorizeRead: () => canRead, reranker: {
      async rerank() {
        if (mode === 'error') throw new Error('private-error');
        if (mode === 'timeout') return new Promise(() => {});
        if (mode === 'revoke') canRead = false;
        if (mode === 'remove') await app.knowledge.remove(spec.id, doc.id, { actor: editor });
        return { inputTokens: mode === 'budget' ? 1001 : 1, results: mode === 'short' ? [] : [
          { index: 0, score: 0.1 }, { index: mode === 'duplicate' ? 0 : mode === 'bounds' ? 2 : 1,
            score: mode === 'nan' ? NaN : 0.5 },
        ] };
      },
    } } });
    for (const id of [doc.id, 'other']) await app.knowledge.upsert(spec.id, { ...doc, id }, { actor: editor });
    const task = await app.start(spec.id, question, opts);
    const expected: Record<string, string> = { error: 'MODEL_ERROR', revoke: 'FORBIDDEN', timeout: 'TIMEOUT',
      remove: 'VERSION_CHANGED', budget: 'BUDGET_EXCEEDED' };
    assert.equal(task.error, expected[mode] ?? 'INVALID_OUTPUT', mode);
    assert.equal(task.metrics?.calls, 0);
    assert.equal(task.trace?.at(-1)?.stage, 'rerank');
    assert.equal(task.trace?.at(-1)?.error, task.error);
    assert.doesNotMatch(JSON.stringify(task), /private-error/);
  }
});
