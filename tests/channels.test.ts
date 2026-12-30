import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { z } from 'zod';
import * as kit from '../src/index.js';
import type { ChannelEvent, Delivery } from '../src/index.js';

const message = (id: string, text: string, user = 'alice', group?: string): ChannelEvent =>
  ({ id, user, group, kind: 'text', text });
const click = (id: string, card: string, approve = true, user = 'lead'): ChannelEvent =>
  ({ id, user, kind: 'decision', card, approve });
function harness(t: TestContext, limits?: Partial<kit.Limits>) {
  const project = 'test-' + randomUUID();
  const directory = mkdtempSync(join(tmpdir(), 'kit-inbox-'));
  const sent: Delivery[] = [];
  const users = new Map<string, kit.Actor>([
    ['alice', { id: 'one', roles: ['run'] }], ['bob', { id: 'two', roles: ['run'] }],
    ['lead', { id: 'three', roles: ['review'] }], ['other', { id: 'four', roles: ['review'] }],
  ]);
  const state = { now: Date.now(), generations: 0, writes: 0, failures: 0, uncertain: false };
  const text = z.strictObject({ text: z.string().min(1).max(5000) });
  async function open(account = 'bot', databaseUrl?: string) {
    const storage = kit.sqliteStore(directory);
    const runtime = kit.createRuntime({
      project, storage, limits, now: () => state.now,
      model: kit.fakeModel(({ input }) => { state.generations++; return input; }),
    });
    const plain = kit.defineAgent({ id: 'summary', version: '1', input: text, output: text,
      system: 'echo', authorize: a => a.roles.includes('run') });
    runtime.register(plain);
    runtime.register({ ...plain, id: 'draft', action: {
      name: 'save', authorize: a => a.roles.includes('review'), current: () => true,
      async execute() {
        state.writes++;
        if (state.uncertain) throw new Error('sensitive');
        return { saved: true };
      },
    } });
    const store = await kit.openChannelStore({ directory, databaseUrl });
    const router = kit.createChannelRouter({
      project, channel: 'test', account, runtime, store, now: () => state.now,
      identify: user => users.get(user), reviewer: 'lead', allowGroup: () => true,
      route: kit.textRoute({ defaultAgent: 'summary', draftAgent: 'draft' }),
      async send(output) {
        if (state.failures > 0) { state.failures--; throw new Error('sensitive'); }
        sent.push(output);
      },
    });
    async function handle(...events: ChannelEvent[]) {
      for (const event of events) await router.enqueue(event);
      await router.drain();
    }
    return { ...router, handle, tasks: () => storage.ledger.list(project),
      async close() { await store.close(); await runtime.close(); } };
  }
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { open, users, sent, state };
}

test('异步入队按机器人去重，同会话按序追问和补充，跨用户、群、时间与重置隔离', async t => {
  const { open, state, sent } = harness(t);
  let app = await open();
  const first = message('m1', '/draft', 'alice', 'group1');
  assert.deepEqual((await Promise.all([app.enqueue(first), app.enqueue(first)])).sort(), [false, true]);
  assert.equal(sent.length, 0);
  await app.drain();
  assert.equal(state.generations, 0);
  await app.close();
  app = await open();
  await app.handle(message('m2', '周会', 'alice', 'group1'), message('m3', '/more 时间', 'alice', 'group1'),
    message('m4', '/more 偷看', 'bob', 'group1'), message('m5', '/more 偷看', 'alice', 'group2'),
    message('m6', '/more 偷看'), first);
  const tasks = await app.tasks();
  assert.deepEqual(new Set(tasks.map(a => [a.agent, a.result])), new Set([
    ['draft', { text: '周会' }], ['draft', { text: '周会\n时间' }],
  ]));
  await app.handle(message('m7', '/reset', 'alice', 'group1'), message('m8', '/more 新内容', 'alice', 'group1'),
    message('m9', '普通会话'));
  state.now += 31 * 60_000;
  await app.handle(message('m10', '/more 过期'));
  assert.equal(state.generations, 3);
  await app.close();
  const second = await open('bot2');
  try {
    await second.handle(message('m9', '另一机器人'), message('m11', '/draft 不同任务'));
    assert.equal(state.generations, 5);
  } finally { await second.close(); }
});

test('限流不重试、不清空或替换上次会话，恢复后可以继续补充', async t => {
  for (const limits of [{ perUser: { perMinute: 1 } }, { maxTotalTokens: 50 }]) {
    const { open, state, sent } = harness(t, limits);
    const app = await open();
    try {
      await app.handle(message('1', '周会'), message('2', '内容'.repeat(50)));
      assert.equal(state.generations, limits.perUser ? 1 : 2);
      assert.equal(sent.length, 2);
      assert.match(JSON.stringify(sent[1]), limits.perUser ? /稍后再试/ : /用量限制/);
    } finally { await app.close(); }
    const resumed = await open();
    try {
      await resumed.handle(message('3', '/more 时间'));
      assert.equal((await resumed.tasks()).length, limits.perUser ? 2 : 3);
      assert.ok((await resumed.tasks()).some(task => (task.result as { text: string } | undefined)?.text === '周会\n时间'));
    } finally { await resumed.close(); }
  }
});

test('私聊审核卡绑定原任务、版本和指定审核人，群内无草稿，重启后只执行一次', async t => {
  const { open, users, sent, state } = harness(t);
  let app = await open();
  await app.handle(message('1', '/draft 私密草稿', 'alice', 'room'));
  const card = sent.find(item => item.kind === 'review');
  assert.ok(card && card.user === 'lead' && card.snapshot.includes('私密草稿'));
  assert.ok(sent.some(m => m.kind === 'text' && m.group === 'room' && !m.text.includes('私密草稿')));
  assert.equal(state.writes, 0);
  await app.close();
  app = await open();
  try {
    await app.handle(click('2', card.card, true, 'other'), click('3', card.card, true, 'alice'),
      { ...click('4', card.card), group: 'room' }, click('5', 'wrong'));
    users.delete('lead');
    await app.handle(click('6', card.card));
    assert.equal(state.writes, 0);
    users.set('lead', { id: 'three', roles: ['review'] });
    await app.handle(click('7', card.card), click('7', card.card), click('8', card.card, false));
    assert.equal(state.writes, 1);
    assert.equal((await app.tasks())[0]?.reviewer, 'three');
    assert.ok(sent.some(m => m.kind === 'text' && m.group === 'room' && m.text.includes('已完成')));
    assert.equal(state.generations, 1);
  } finally { await app.close(); }
});

for (const expected of ['rejected', 'expired', 'uncertain']) {
  test('审批 ' + expected + ' 不补写且不泄露异常', async t => {
    const { open, sent, state } = harness(t);
    const app = await open();
    try {
      await app.handle(message('1', '/draft 待审核'));
      const card = sent.find(item => item.kind === 'review');
      assert.ok(card);
      if (expected === 'expired') state.now += 86_400_001;
      state.uncertain = expected === 'uncertain';
      await app.handle(click('2', card.card, expected !== 'rejected'), click('3', card.card));
      assert.equal((await app.tasks())[0]?.status, expected);
      assert.equal(state.writes, Number(state.uncertain));
      assert.ok(!JSON.stringify(sent).includes('sensitive'));
      if (state.uncertain) assert.match(JSON.stringify(sent), /核对/);
    } finally { await app.close(); }
  });
}

test('未知身份和入队后撤权均不处理，审核人无发起权限', async t => {
  const { open, users, state, sent } = harness(t);
  const app = await open();
  try {
    assert.equal(await app.enqueue(message('1', '内容', 'anonymous')), false);
    await app.enqueue(message('2', '内容'));
    users.delete('alice');
    await app.handle(message('3', '内容', 'lead'));
    assert.equal(state.generations, 0);
    assert.ok(!JSON.stringify(sent).includes('内容'));
  } finally { await app.close(); }
});

test('回复失败后重启仅补发，超过重试上限可按事件恢复，不重做任务', async t => {
  const { open, state, sent } = harness(t);
  let app = await open();
  state.failures = 3;
  const original = message('1', '内容');
  await app.handle(original);
  assert.equal(sent.length, 0);
  await app.close();
  app = await open();
  try {
    for (let i = 0; i < 4; i++) { state.now += 60_000; await app.drain(); }
    assert.equal(sent.length, 0);
    assert.equal(await app.retry('1'), true);
    await app.handle(original);
    assert.equal(sent.length, 1);
    assert.equal(state.generations, 1);
    assert.equal(await app.retry('1'), false);
  } finally { await app.close(); }
});

test('PostgreSQL 渠道入队去重与重启续接', { skip: !process.env.TEST_DATABASE_URL }, async t => {
  const { open, state } = harness(t);
  const project = randomUUID();
  const first = await open(project, process.env.TEST_DATABASE_URL);
  await first.enqueue(message('1', '/draft'));
  await first.close();
  const app = await open(project, process.env.TEST_DATABASE_URL);
  try {
    await app.handle(message('1', '/draft'), message('2', '跨进程'));
    assert.equal(state.generations, 1);
    assert.equal((await app.tasks())[0]?.status, 'waiting');
  } finally { await app.close(); }
});

test('群发送失败仍投递私聊审批卡，重试仅补发群消息', async t => {
  const { open, state, sent } = harness(t);
  const app = await open();
  try {
    state.failures = 1;
    await app.handle(message('1', '/draft 审核内容', 'alice', 'room'));
    assert.equal(sent.filter(m => m.kind === 'review').length, 1);
    state.now += 10_000;
    await app.drain();
    assert.equal(sent.filter(m => m.kind === 'review').length, 1);
    assert.equal(sent.filter(m => m.kind === 'text' && m.group === 'room').length, 1);
    assert.equal(state.generations, 1);
  } finally { await app.close(); }
});

test('补发结果前重新校验发起人的当前任务权限', async t => {
  const { open, state, sent, users } = harness(t);
  const app = await open();
  try {
    state.failures = 1;
    await app.handle(message('1', '敏感的结果'));
    users.set('alice', { id: 'one', roles: [] });
    state.now += 10_000;
    await app.drain();
    assert.ok(!JSON.stringify(sent).includes('敏感的结果'));
    assert.equal(state.generations, 1);
  } finally { await app.close(); }
});
