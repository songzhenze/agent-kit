import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { z } from 'zod';
import { offline, orderTransfer } from '../examples/desktop.js';
import {
  createAgentDesktop, createDesktopTool, createRuntime, defineAgent, fakeModel, type DesktopDriver, type DesktopState, type Task,
} from '../src/index.js';

const actor = { id: 'operator', roles: ['read-orders'] };
const reviewer = { id: 'reviewer', roles: ['review-drafts'] };
const input = { record: 'DEMO-1024', goal: '填写预计到港日期' };

function fixture(t: TestContext, model = offline) {
  const source = { instance: 'order-window', values: { Order: input.record, ETA: '2027-01-16', ATA: '2027-01-17' } };
  const target = { instance: 'draft-window', values: { Order: input.record, Date: 'pending' } };
  const writes: string[] = [];
  const driver: DesktopDriver = {
    async read(view): Promise<DesktopState> { return view.app === 'KitOrder' ? source : target; },
    async replace(view, expected, key, value) {
      assert.equal(view.app, 'KitDraft');
      assert.deepEqual(expected, target);
      assert.equal(key, 'Date');
      writes.push(value);
      target.values.Date = value;
    },
  };
  const app = createRuntime({ project: 'desktop', model });
  t.after(app.close);
  const agent = orderTransfer(driver);
  app.register(agent);
  const start = (requestKey = 'one') => app.start(agent.id, input, { actor, requestKey });
  const decide = (task: Task, approve = true, signal?: AbortSignal) =>
    app.decide(task.id, { actor: reviewer, revision: task.revision, approve, signal });
  return { start, decide, driver, writes, source, target, app };
}

test('规划器只获得单个获准字段，未授权记录在读取桌面前被拒绝', async t => {
  const reads: string[][] = [];
  const query = createDesktopTool({
    name: 'lookup', description: '查询到港信息',
    source: { app: 'KitOrder', title: 'Order', record: 'Order', fields: ['ETA', 'ATA'] },
    authorize: (who, args) => who.id === actor.id && args.record === input.record,
    driver: {
      async read(view) {
        reads.push(view.fields);
        return { instance: 'test', values: { Order: input.record, ETA: '2027-01-16', ATA: 'private' } };
      },
    },
  });
  assert.equal(query.input.safeParse({ record: input.record, field: 'Password' }).success, false);
  const model = fakeModel(request => {
    const { input, observations } = z.object({
      input: query.input, observations: z.array(z.object({ output: query.output })),
    }).parse(request.input);
    assert.doesNotMatch(JSON.stringify(request.input), /private/);
    return observations.length ? { plan: [], next: { finish: observations[0]!.output } }
      : { plan: ['核对字段'], next: { tool: query.name, input } };
  });
  const app = createRuntime({ project: 'desktop', model });
  t.after(app.close);
  app.register(defineAgent({
    id: 'read', version: '1', input: query.input, output: query.output, system: '只查订单',
    authorize: () => true, planning: { tools: [query], maxRounds: 2 },
  }));
  const run = (record: string) => app.start('read', { record, field: 'ETA' }, { actor, requestKey: record });
  assert.equal((await run('other')).error, 'FORBIDDEN');
  assert.deepEqual((await run(input.record)).result, { value: '2027-01-16' });
  assert.deepEqual(reads, [['Order', 'ETA']]);
});

test('桌面仅投影白名单值，审批前不写，拒绝、越权和重复审批没有额外动作', async t => {
  const requests: unknown[] = [];
  const f = fixture(t, { name: 'test', generate(request) {
    requests.push(request.input);
    return offline.generate(request);
  } });
  Object.assign(f.source.values, { internal: 'private-note' });
  assert.equal((await f.decide(await f.start(), false)).status, 'rejected');
  const task = await f.start('two');
  assert.equal(task.status, 'waiting');
  assert.equal(task.metrics?.calls, 1);
  assert.doesNotMatch(JSON.stringify([requests, task]), /private-note|order-window|draft-window/);
  await assert.rejects(f.app.decide(task.id, { actor, revision: task.revision, approve: true }), { code: 'FORBIDDEN' });
  assert.deepEqual(f.writes, []);
  const done = await f.decide(task);
  assert.equal(done.status, 'succeeded');
  assert.equal((done.receipt as { applicationCommit: string }).applicationCommit, 'not_verified');
  await assert.rejects(f.decide(task), { code: 'CONFLICT' });
  assert.equal((await f.start('two')).id, task.id);
  assert.deepEqual(f.writes, ['2027-01-16']);
});

test('来源与目标订单不一致时不调用模型', async t => {
  const f = fixture(t);
  const read = f.driver.read;
  let reads = 0;
  f.driver.read = (...args) => { reads++; return read(...args); };
  const denied = await f.app.start('order-draft', { ...input, record: 'denied' }, { actor, requestKey: 'denied' });
  assert.equal(denied.error, 'TOOL_ERROR');
  assert.equal(reads, 0);
  f.source.values.Order = 'another';
  const task = await f.start();
  assert.equal(task.error, 'TOOL_ERROR');
  assert.equal(task.metrics?.calls, 0);
});

test('模型伪造日期、选择错误字段、替换目标或伪造版本均不进入审批', async t => {
  for (const patch of [{ after: '2027-02-02' }, { from: 'ATA', after: '2027-01-17' },
    { destination: 'other' }, { revision: '0'.repeat(24) }]) {
    const f = fixture(t, fakeModel(async req => ({ ...(await offline.generate(req)).value as object, ...patch })));
    assert.equal((await f.start()).error, 'INVALID_OUTPUT');
    assert.equal(f.writes.length, 0);
  }
});

test('同名窗口重开、来源或旧值变化不能使用旧审批', async t => {
  for (const change of ['source', 'window', 'target']) {
    const f = fixture(t);
    const task = await f.start();
    if (change === 'source') f.source.values.ETA = '2028-01-16';
    if (change === 'window') f.target.instance = 'reopened';
    if (change === 'target') f.target.values.Date = 'updated';
    assert.equal((await f.decide(task)).error, 'STALE_ACTION');
    assert.equal(f.writes.length, 0);
  }
});

test('桌面动作开始后中止，结果待核对且不重放', async t => {
  const f = fixture(t);
  const task = await f.start();
  const controller = new AbortController();
  f.driver.replace = async (_view, _state, _field, value, signal) => {
    f.writes.push(value);
    controller.abort();
    signal.throwIfAborted();
  };
  assert.equal((await f.decide(task, true, controller.signal)).status, 'uncertain');
  await assert.rejects(f.decide(task), { code: 'CONFLICT' });
  assert.equal(f.writes.length, 1);
});

// Exercise the real process boundary with a disposable CLI, without desktop access.
test('CLI 校验版本、窗口和完整快照，使用 stdin，回读不符或回执不明确不重试', {
  skip: process.platform === 'win32',
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kit-driver-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'cli');
  const state = join(dir, 'state');
  const log = join(dir, 'log');
  await writeFile(path, `#!${process.execPath}
const fs = require('node:fs');
const [command, ...args] = process.argv.slice(2);
const state = ${JSON.stringify(state)};
const { mode, value } = JSON.parse(fs.readFileSync(state));
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify([command, args, process.env.AGENT_DESKTOP_HOME])+'\\n');
const win = { id: 'w-1', title: 'Draft', app_name: 'KitDraft', pid: 123, process_instance: 'p', accessible: true, minimized: false };
const field = { role: 'textfield', ref_id: '@s1:e1', native_id: { value: 'Date' }, value,
  available_actions: ['SetValue'], states: mode === 'secure' ? ['protected'] : [] };
let data;
if(command === 'version') data = { version: mode === 'version' ? '2.0.0' : '1.4.1' };
if(command === 'list-windows') data = mode === 'ambiguous' ? [win,win] : [win];
if(command === 'snapshot') data = { app: 'KitDraft', window: win, complete: mode !== 'partial', snapshot_id: 's1',
  tree: { role:'window', children: mode === 'duplicate' ? [field,field] : [field] } };
if(command === 'set-value') {
  const input = fs.readFileSync(0, 'utf8');
  fs.writeFileSync(state, JSON.stringify({mode, value: mode === 'mismatch' ? value : input}));
  data = {action: command, details: {verification_scope:'element_value'},
    disposition:{delivery: mode === 'unknown' ? 'delivered_unverified' : 'delivered_verified'}};
}
console.log(JSON.stringify({version:'2.7', command, data, ok:true}));
`, { mode: 0o700 });
  const view = { app: 'KitDraft', title: 'Draft', fields: ['Date'] };
  const signal = new AbortController().signal;
  const reset = (mode: string) => writeFile(state, JSON.stringify({ mode, value: 'pending' }));
  for (const mode of ['version', 'secure', 'partial', 'ambiguous', 'duplicate']) {
    await reset(mode);
    await assert.rejects(createAgentDesktop(path).read(view, signal), { code: 'TOOL_ERROR' });
  }
  const driver = createAgentDesktop(path);
  await reset('normal');
  const expected = await driver.read(view, signal);
  const value = '日期 2027-01-16';
  await driver.replace(view, expected, 'Date', value, signal);
  assert.equal(JSON.parse(await readFile(state, 'utf8')).value, value);
  await assert.rejects(driver.replace(view, expected, 'Date', value, signal), { code: 'STALE_ACTION' });
  for (const mode of ['mismatch', 'unknown']) {
    await reset(mode);
    await assert.rejects(driver.replace(view, expected, 'Date', value, signal), { code: 'TOOL_ERROR' });
  }
  const calls = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(calls.filter(([name]) => name === 'set-value').length, 3);
  assert.doesNotMatch(JSON.stringify(calls), /2027-01-16/);
  for (const [name, args, home] of calls) {
    if (name === 'set-value') assert.deepEqual(args, ['@s1:e1', '--stdin']);
    await assert.rejects(readFile(home), { code: 'ENOENT' });
  }
});
