import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Pool } from 'pg';
import { postgresLedger, sqliteLedger, type Ledger } from '../src/ledger.js';
import type { Task } from '../src/types.js';

function fixture(project = 'project'): Task {
  return {
    id: randomUUID(), project, agent: 'draft', version: '1', requestKey: "external:it's-a-test",
    status: 'waiting', createdAt: 1_800_000_000_000, updatedAt: 1_800_000_000_001, revision: 0,
    result: { body: '草稿', data: [true, null, 3] },
  };
}

function localPath(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'agent-kit-ledger-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, 'private', 'tasks.sqlite');
}

test('SQLite 自动建私有目录和文件，关闭重开后仍有原始快照', async (t) => {
  const path = localPath(t);
  const ledger = sqliteLedger(path);
  const input = fixture();
  const expected = structuredClone(input);
  try {
    const stored = await ledger.create(input);
    assert.deepEqual(stored, input);
    input.result = 'changed by caller';
    stored.result = 'changed by reader';
    assert.deepEqual(await ledger.get(input.project, input.id), expected);
    if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o077, 0);
  } finally { await ledger.close(); }
  await assert.rejects(ledger.get(input.project, input.id), { message: 'LEDGER_ERROR' });
  const reopened = sqliteLedger(path);
  t.after(reopened.close);
  assert.deepEqual(await reopened.get(input.project, input.id), expected);
  assert.deepEqual(await reopened.create({ ...input, id: randomUUID() }), expected);
});

test('项目隔离，重复事件返回原任务，重复任务 ID 和序列化失败不泄露异常', async (t) => {
  const ledger = sqliteLedger(':memory:');
  t.after(ledger.close);
  const initial = await ledger.create(fixture());
  assert.equal(await ledger.get('other', initial.id), undefined);
  assert.deepEqual(await ledger.list('other'), []);
  const other = await ledger.create({ ...initial, project: 'other', result: '独立记录' });
  assert.deepEqual(await ledger.get('other', initial.id), other);
  const duplicate = await ledger.create({
    ...initial, id: randomUUID(), agent: 'different', result: '替换请求', status: 'succeeded',
  });
  assert.deepEqual(duplicate, initial);
  await assert.rejects(ledger.create({ ...initial, requestKey: 'different' }), { message: 'LEDGER_ERROR' });
  const bad = { toJSON() { throw new Error('private-content'); } };
  await assert.rejects(ledger.create({ ...initial, result: bad }), { message: 'LEDGER_ERROR' });
  assert.deepEqual(await ledger.list(initial.project), [initial]);
});

test('版本必须恰好前进一步，身份字段不能更改', async (t) => {
  const ledger = sqliteLedger(':memory:');
  t.after(ledger.close);
  const task = await ledger.create(fixture());
  const update: Task = { ...task, revision: 1, status: 'executing', updatedAt: task.updatedAt + 1 };
  const changes: Partial<Task>[] = [
    { id: randomUUID() }, { project: 'other' }, { version: '2' }, { agent: 'other' },
    { requestKey: 'other' }, { createdAt: task.createdAt + 1 }, { revision: 0 }, { revision: 2 },
    { revision: 1.5 }, { revision: NaN },
  ];
  for (const changeset of changes) assert.equal(await ledger.replace({ ...update, ...changeset }, 0), false);
  assert.deepEqual(await ledger.get(task.project, task.id), task);
  assert.equal(await ledger.replace(update, 0), true);
  assert.equal(await ledger.replace({ ...update, status: 'cancelled' }, 0), false);
  assert.deepEqual(await ledger.get(task.project, task.id), update);
});

test('先按项目和状态筛选，再按最近更新时间降序返回至多 100 条', async (t) => {
  const ledger = sqliteLedger(':memory:');
  t.after(ledger.close);
  const base = fixture();
  for (let i = 0; i < 105; i++) {
    await ledger.create({
      ...base, id: String(i), requestKey: String(i), updatedAt: base.updatedAt + i,
      status: i < 2 ? 'waiting' : 'succeeded',
    });
  }
  const recent = await ledger.list(base.project);
  assert.deepEqual(recent.map(({ id }) => id), Array.from({ length: 100 }, (_, i) => String(104 - i)));
  assert.deepEqual((await ledger.list(base.project, 'waiting')).map(({ id }) => id), ['1', '0']);
  const task = await ledger.get(base.project, '0');
  assert.ok(task);
  assert.equal(await ledger.replace({
    ...task, updatedAt: base.updatedAt + 105, revision: 1, status: 'rejected',
  }, 0), true);
  assert.equal((await ledger.list(base.project))[0]?.id, '0');
  assert.equal((await ledger.list(base.project, 'waiting')).length, 1);
  assert.equal((await ledger.list(base.project, 'rejected'))[0]?.id, '0');
});

async function race(first: Ledger, second: Ledger, project: string) {
  const task = fixture(project);
  const [a, b] = await Promise.all([
    first.create(task),
    second.create({ ...task, id: randomUUID(), result: '另一份输入' }),
  ]);
  assert.deepEqual(a, b);
  const updatedAt = a.updatedAt + 1;
  const approve: Task = { ...a, status: 'executing', revision: 1, updatedAt };
  const reject: Task = { ...a, status: 'rejected', revision: 1, updatedAt };
  const [approved, rejected] = await Promise.all([first.replace(approve, 0), second.replace(reject, 0)]);
  assert.notEqual(approved, rejected);
  const winner = approved ? approve : reject;
  assert.deepEqual(await second.get(project, a.id), winner);
  assert.deepEqual(await first.list(project, winner.status), [winner]);
  assert.deepEqual(await second.create(task), winner);
  assert.equal(await first.replace({ ...winner, version: '2', revision: 2 }, 1), false);
}

test('SQLite 两个连接并发处理同一事件和审批，只有一个状态更新成功', async (t) => {
  const path = localPath(t);
  const first = sqliteLedger(path);
  t.after(first.close);
  const second = sqliteLedger(path);
  t.after(second.close);
  await race(first, second, 'parallel');
});

const url = process.env.TEST_DATABASE_URL;
test('PostgreSQL 两个独立连接池并发去重和更新', {
  skip: !url && '需要专用 TEST_DATABASE_URL',
}, async (t) => {
  assert.ok(url);
  const project = `ledger-test-${randomUUID()}`;
  const first = await postgresLedger(url);
  t.after(first.close);
  const second = await postgresLedger(url);
  t.after(second.close);
  t.after(async () => {
    const cleanup = new Pool({ connectionString: url });
    try { await cleanup.query('DELETE FROM agent_kit_tasks WHERE project = $1', [project]); }
    finally { await cleanup.end(); }
  });
  await race(first, second, project);
});
