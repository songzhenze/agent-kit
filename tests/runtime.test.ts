import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { createRuntime, defineAgent, fakeModel, memoryStore, KitError, type Model, type Task } from '../src/index.js';
import { operator, reviewer } from '../examples/agents.js';

const text = 'test-private-material';
const input = { text };
const schema = z.strictObject({ text: z.string() });
const startOptions = { actor: operator, requestKey: 'evt:1' };
const decision = { actor: reviewer, approve: true, revision: 1 };
const example = defineAgent({
  id: 'example', version: '1', system: 'Copy one value', input: schema, output: schema,
  authorize: (actor) => actor.roles.includes('run'),
});

function fixture(t: TestContext, options: Partial<Parameters<typeof createRuntime>[0]> = {}) {
  const events: unknown[] = [];
  const kit = createRuntime({ project: 'tests', model: fakeModel(() => input),
    onEvent: (event) => events.push(event), ...options });
  t.after(kit.close);
  kit.register(example);
  return { kit, events };
}

function reviewed(execute: () => Promise<unknown> = async () => ({ ok: true })) {
  return {
    ...example, id: 'reviewed',
    action: { name: 'write', authorize: (actor: typeof reviewer) => actor.roles.includes('review'),
      current: () => true, execute },
  };
}

test('直接提取只调用一次模型，按项目事件去重，限制输入、身份和日志字段', async (t) => {
  const { kit, events } = fixture(t);
  const start = () => kit.start('example', input, startOptions);
  const success = await start();
  assert.equal(success.status, 'succeeded');
  assert.deepEqual(success.result, input);
  assert.equal(success.metrics?.calls, 1);
  assert.equal((await start()).id, success.id);
  assert.equal(events.length, 2);
  assert.doesNotMatch(JSON.stringify(events), /test-private|fingerprint|requestKey|operator/);
  await assert.rejects(kit.start('example', { text: 'different' }, startOptions), { code: 'CONFLICT' });
  await assert.rejects(kit.start('example', { ...input, extra: 'private' }, startOptions), { code: 'INVALID_INPUT' });
  await assert.rejects(kit.start('example', input, { ...startOptions, actor: reviewer }), { code: 'FORBIDDEN' });
  await assert.rejects(kit.get(success.id, { ...operator, id: 'different' }), { code: 'FORBIDDEN' });
  assert.throws(() => kit.register(example), { code: 'INVALID_CONFIG' });
});

test('输入检查、用量和步数限制生效，无法确认用量时不放行', async (t) => {
  const { kit } = fixture(t, { limits: { maxInputBytes: 10 } });
  await assert.rejects(kit.start('example', input, startOptions), { code: 'INVALID_INPUT' });
  for (const model of [
    fakeModel(() => input),
    { name: 'without-usage', generate: async () => ({ value: input }) },
  ] satisfies Model[]) {
    const { kit } = fixture(t, { model, limits: { maxTotalTokens: 1 } });
    const result = await kit.start('example', input, startOptions);
    assert.equal(result.error, 'BUDGET_EXCEEDED');
    assert.equal(result.result, undefined);
  }
  const limited = fixture(t, { limits: { maxSteps: 1 } }).kit;
  limited.register(reviewed());
  assert.equal((await limited.start('reviewed', input, startOptions)).error, 'BUDGET_EXCEEDED');
});

test('模型输出结构、拒绝及超时都返回受控错误，不泄露异常内容', async (t) => {
  for (const [model, error] of [
    [fakeModel(() => ({ extra: true })), 'INVALID_OUTPUT'],
    [fakeModel(() => { throw new Error(text); }), 'MODEL_ERROR'],
    [fakeModel(() => { throw new KitError('MODEL_BUSY'); }), 'MODEL_BUSY'],
    [fakeModel(() => new Promise(() => {})), 'TIMEOUT'],
  ] as const) {
    const { kit } = fixture(t, { model, limits: { timeoutMs: 75 } });
    const result = await kit.start('example', input, startOptions);
    assert.equal(result.status, 'failed');
    assert.equal(result.error, error);
    assert.ok(!JSON.stringify(result).includes(text));
  }
});

test('只读工具遇到 BUSY 时有限重试，结果必须通过结构与业务校验', async (t) => {
  let reads = 0;
  const { kit } = fixture(t);
  const spec = defineAgent({
    ...reviewed(), reader: {
      name: 'lookup', output: schema, async read() {
        if (!reads++) throw new KitError('BUSY');
        return input;
      },
    },
    validate: (out, _, source) => out.text === source.text,
  });
  kit.register(spec);
  const result = await kit.start(spec.id, input, startOptions);
  assert.equal(result.status, 'waiting');
  assert.equal(result.metrics?.reads, 2);
  assert.equal(result.metrics?.calls, 1);
  kit.register({ ...spec, id: 'invalid', validate: () => false });
  assert.equal((await kit.start('invalid', input, { ...startOptions, requestKey: 'evt:2' })).error, 'INVALID_OUTPUT');
  kit.register({ ...spec, id: 'bad-reader', reader: { ...spec.reader!, read: async () => null } });
  assert.equal((await kit.start('bad-reader', input, { ...startOptions, requestKey: 'evt:3' })).error, 'TOOL_ERROR');
});

test('并发、分钟限额及运行中取消，调用者断开时取消信号传递到底层', async (t) => {
  const started = Promise.withResolvers<AbortSignal>();
  const { kit } = fixture(t, { limits: { concurrency: 1, perMinute: 2 }, model: fakeModel(({ signal }) => {
    started.resolve(signal);
    return new Promise(() => {});
  }) });
  const abort = new AbortController();
  const running = kit.start('example', input, { ...startOptions, signal: abort.signal });
  const signal = await started.promise;
  await assert.rejects(kit.start('example', input, startOptions), { code: 'BUSY' });
  abort.abort();
  assert.equal((await running).status, 'cancelled');
  assert.ok(signal.aborted);
  assert.equal((await kit.start('example', input, startOptions)).status, 'cancelled');
  await assert.rejects(kit.start('example', input, startOptions), { code: 'BUSY' });
});

test('拒绝、过期、越权、取消、版本变化或业务条件失效均不会写入', async (t) => {
  let writes = 0;
  let now = Date.now();
  const { kit } = fixture(t, { now: () => now, limits: { approvalTtlMs: 10 } });
  const spec = reviewed(async () => ++writes);
  kit.register(spec);
  const start = (requestKey: string) => kit.start(spec.id, input, { actor: operator, requestKey });
  const pending = await start('reject');
  await assert.rejects(kit.decide(pending.id, { ...decision, actor: operator }), { code: 'FORBIDDEN' });
  await assert.rejects(kit.decide(pending.id, { ...decision, revision: 0 }), { code: 'CONFLICT' });
  assert.equal((await kit.decide(pending.id, { ...decision, approve: false })).status, 'rejected');
  const expiring = await start('expire');
  now += 10;
  await assert.rejects(kit.decide(expiring.id, decision), { code: 'EXPIRED' });
  const cancelled = await start('cancel');
  assert.equal((await kit.cancel(cancelled.id, operator)).status, 'cancelled');
  await assert.rejects(kit.decide(cancelled.id, decision), { code: 'CONFLICT' });
  kit.register({ ...spec, version: '2', action: { ...spec.action, current: () => false } });
  const stale = await start('stale');
  assert.equal(stale.version, '2');
  assert.equal((await kit.decide(stale.id, decision)).error, 'STALE_ACTION');
  assert.equal(writes, 0);
});

test('审批内容以服务端快照为准，两次批准只有一次写入', async (t) => {
  const { kit } = fixture(t);
  let writes = 0;
  const spec = reviewed();
  kit.register({ ...spec, action: { ...spec.action, async execute(data, context) {
    assert.deepEqual(data, input);
    writes++;
    return { key: context.idempotencyKey };
  } } });
  const pending = await kit.start(spec.id, input, startOptions);
  pending.result = { text: 'modified' };
  const results = await Promise.allSettled([kit.decide(pending.id, decision), kit.decide(pending.id, decision)]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(writes, 1);
  const task = await kit.get(pending.id, reviewer);
  assert.equal(task.status, 'succeeded');
  assert.deepEqual(task.receipt, { key: 'tests/' + pending.id });
  assert.equal(task.reviewer, reviewer.id);
  assert.equal(task.metrics?.calls, 1);
});

test('下游写入后断连或超时，标记待核对并禁止重放', async (t) => {
  for (const mode of ['timeout', 'disconnect']) {
    let writes = 0;
    const { kit } = fixture(t, { limits: { timeoutMs: 250 } });
    const spec = reviewed(async () => {
      writes++;
      if (mode === 'timeout') return new Promise(() => {});
      throw new Error('private');
    });
    kit.register(spec);
    const pending = await kit.start(spec.id, input, startOptions);
    const task = await kit.decide(pending.id, decision);
    assert.equal(task.status, 'uncertain');
    assert.equal((await kit.start(spec.id, input, startOptions)).status, 'uncertain');
    await assert.rejects(kit.decide(pending.id, decision), { code: 'CONFLICT' });
    assert.equal(writes, 1);
  }
});

test('停止的 worker 不重试已经领取的写入；不同项目与未注册版本不能恢复', async (t) => {
  const storage = memoryStore();
  const { kit } = fixture(t, { storage });
  const spec = reviewed();
  kit.register(spec);
  const pending = await kit.start(spec.id, input, startOptions);
  const service = (project: string) => createRuntime({ model: fakeModel(() => input), project, storage });
  const other = service('other');
  other.register(spec);
  await assert.rejects(other.get(pending.id, reviewer), { code: 'NOT_FOUND' });
  const upgrade = service('tests');
  upgrade.register({ ...spec, version: '2' });
  await assert.rejects(upgrade.decide(pending.id, decision), { code: 'VERSION_CHANGED' });
  const executing: Task = { ...pending, status: 'executing', revision: 2 };
  assert.equal(await storage.ledger.replace(executing, pending.revision), true);
  assert.equal((await kit.recover(pending.id, reviewer)).status, 'uncertain');
  await assert.rejects(kit.decide(pending.id, decision), { code: 'CONFLICT' });
});

test('未返回回执保持待核对，人工凭证只能登记一次且不会触发第二次执行', async (t) => {
  for (const applied of [true, false]) {
    let writes = 0;
    const { kit } = fixture(t);
    const spec = reviewed(async () => { writes++; });
    kit.register(spec);
    const pending = await kit.start(spec.id, input, startOptions);
    const unknown = await kit.decide(pending.id, decision);
    assert.equal(unknown.status, 'uncertain');
    assert.equal(unknown.approved, true);
    const options = { revision: unknown.revision, actor: reviewer, applied, evidenceId: 'check:1234' };
    await assert.rejects(kit.reconcile(pending.id, { ...options, actor: operator }), { code: 'FORBIDDEN' });
    await assert.rejects(kit.reconcile(pending.id, { ...options, revision: 1 }), { code: 'CONFLICT' });
    await assert.rejects(kit.reconcile(pending.id, { ...options, evidenceId: '' }), { code: 'INVALID_INPUT' });
    const checked = await kit.reconcile(pending.id, options);
    assert.equal(checked.status, applied ? 'succeeded' : 'failed');
    assert.equal(checked.reconciliation?.evidenceId, options.evidenceId);
    assert.equal(checked.reconciliation?.by, reviewer.id);
    assert.equal((await kit.get(pending.id, reviewer)).error, applied ? undefined : 'NOT_APPLIED');
    await assert.rejects(kit.reconcile(pending.id, options), { code: 'CONFLICT' });
    assert.equal(writes, 1);
  }
});

test('审批过期或权限在领取写入期间被收回时，外部调用次数为零', async (t) => {
  for (const expired of [true, false]) {
    let writes = 0;
    let allowed = true;
    let now = 1000;
    const { kit } = fixture(t, {
      now: () => now, limits: { approvalTtlMs: 1000 },
      onEvent(event) {
        if (event.status === 'executing') {
          if (expired) now += 1000;
          else allowed = false;
        }
      },
    });
    const spec = reviewed(async () => ++writes);
    kit.register({ ...spec, action: { ...spec.action, authorize: (actor) => allowed && spec.action.authorize(actor) } });
    const pending = await kit.start(spec.id, input, startOptions);
    const result = await kit.decide(pending.id, decision);
    assert.equal(result.error, expired ? 'EXPIRED' : 'FORBIDDEN');
    assert.equal(writes, 0);
  }
});

test('同一服务并存新旧版本，待审任务走旧定义，新任务走新定义', async (t) => {
  const { kit } = fixture(t);
  const spec = reviewed(async () => ({ version: '1' }));
  kit.register(spec);
  const pending = await kit.start(spec.id, input, startOptions);
  kit.register({ ...spec, version: '2', action: { ...spec.action, execute: async () => ({ version: '2' }) } });
  const newer = await kit.start(spec.id, input, { ...startOptions, requestKey: 'new' });
  for (const task of [pending, newer]) {
    const approved = await kit.decide(task.id, decision);
    assert.deepEqual(approved.receipt, { version: task.version });
  }
  assert.equal(newer.version, '2');
});

test('领取期间资料更新，写入前最后一次核对必须拒绝旧提案', async (t) => {
  let revision = 1;
  let writes = 0;
  const { kit } = fixture(t, {
    onEvent(event) { if (event.status === 'executing') revision++; },
  });
  const spec = reviewed(async () => ++writes);
  kit.register({ ...spec, action: { ...spec.action, current: () => revision === 1 } });
  const pending = await kit.start(spec.id, input, startOptions);
  const task = await kit.decide(pending.id, decision);
  assert.equal(task.error, 'STALE_ACTION');
  assert.equal(task.status, 'failed');
  assert.equal(writes, 0);
});

test('剩余步数不足以写入时不送审，升级后缩减预算也不会卡住待审任务', async (t) => {
  const storage = memoryStore();
  let writes = 0;
  const spec = reviewed(async () => ++writes);
  const { kit } = fixture(t, { storage, limits: { maxSteps: 2 } });
  kit.register(spec);
  const rejected = await kit.start(spec.id, input, startOptions);
  assert.equal(rejected.status, 'failed');
  assert.equal(rejected.error, 'BUDGET_EXCEEDED');
  const previous = createRuntime({ project: 'tests', model: fakeModel(() => input), storage, limits: { maxSteps: 3 } });
  previous.register(spec);
  const pending = await previous.start(spec.id, input, { ...startOptions, requestKey: 'older' });
  assert.equal(pending.status, 'waiting');
  const result = await kit.decide(pending.id, decision);
  assert.equal(result.status, 'failed');
  assert.equal(result.error, 'BUDGET_EXCEEDED');
  assert.equal(writes, 0);
});

test('只读复核超时后，即使忽略取消信号并返回成功也不执行写入', async (t) => {
  const ready = Promise.withResolvers<boolean>();
  const { kit } = fixture(t, { limits: { timeoutMs: 250 } });
  let writes = 0;
  const spec = reviewed(async () => ++writes);
  kit.register({ ...spec, action: { ...spec.action, current: () => ready.promise } });
  const pending = await kit.start(spec.id, input, startOptions);
  const result = await kit.decide(pending.id, decision);
  assert.equal(result.status, 'failed');
  assert.equal(result.error, 'TIMEOUT');
  ready.resolve(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(writes, 0);
});
