import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createChatModel, createRuntime, createTextAssistant, fakeModel, type Model } from '../src/index.js';
import { evaluate } from '../examples/evaluate.js';

const profile = {
  title: '维修 · 工单核对', version: '1',
  fields: [{ name: '设备', aliases: ['ID'], example: 'DEMO-01' }, { name: '故障', example: '温度过高' }],
};
const { agent, offline } = createTextAssistant('maintenance', profile);
const actor = { id: 'worker', roles: ['run'] };
const empty = { name: '故障', status: '未提取', candidates: [] };
const single = { name: '设备', status: '待核对', candidates: [{ value: 'P-1', line: 1 }] };

async function run(text: string, model: Model = offline) {
  const runtime = createRuntime({ project: 'test', model });
  try {
    runtime.register(agent);
    return await runtime.start(agent.id, { text }, { actor, requestKey: 'one' });
  } finally { await runtime.close(); }
}

test('仅按原文字段提取，保留空行、中文冒号和冲突值，重复值去重', async () => {
  const task = await run('\r\nid: P-1\r\n设备：P-1\nID：P-2\n无关字段：未授权');
  assert.equal(task.status, 'succeeded');
  assert.equal(task.action, undefined);
  assert.deepEqual(task.result, { fields: [
    { name: '设备', status: '多值待核对', candidates: [{ value: 'P-1', line: 2 }, { value: 'P-2', line: 4 }] }, empty,
  ] });
  assert.equal((await run('设备：' + 'a'.repeat(121))).error, 'INVALID_OUTPUT');
  assert.equal((await run(Array.from({ length: 13 }, (_, i) => 'ID: ' + i).join('\n'))).error, 'INVALID_OUTPUT');
});

test('未授权者、角色注入和无效材料在模型前拦截', async t => {
  let calls = 0;
  const runtime = createRuntime({ project: 'test', model: fakeModel(() => { calls++; }) });
  t.after(runtime.close);
  runtime.register(agent);
  await assert.rejects(runtime.start(agent.id, { text: 'ID: X' }, {
    actor: { id: 'reviewer', roles: ['review'] }, requestKey: 'one',
  }), { code: 'FORBIDDEN' });
  for (const input of [{ text: 'x', actor }, { text: ' ' }, { text: 'a'.repeat(8001) }])
    await assert.rejects(runtime.start(agent.id, input, { actor, requestKey: 'two' }), { code: 'INVALID_INPUT' });
  assert.equal(calls, 0);
});

test('拒绝模型臆造、错行、丢字段、换序、隐瞒多值和额外动作', async () => {
  for (const reply of [
    { fields: [single, empty] }, { fields: [empty, single] }, { fields: [single] },
    { fields: [single, empty], action: 'send' },
    ...['P-3', 'P-1', 'P-2'].map(value => ({ fields: [
      { ...single, status: '多值待核对', candidates: [...single.candidates, { value, line: 1 }] }, empty,
    ] })),
  ]) {
    const task = await run('ID: P-1\nID: P-2', fakeModel(() => reply));
    assert.equal(task.error, 'INVALID_OUTPUT');
    assert.equal(task.result, undefined);
  }
  for (const field of [{ ...single, candidates: [{ value: '伪造', line: 1 }] },
    { ...single, candidates: [{ value: 'P-1', line: 2 }] }])
    assert.equal((await run('需要核对 P-1', fakeModel(() => ({ fields: [field, empty] })))).error, 'INVALID_OUTPUT');
});

test('真实 LangChain 客户端通过模拟 API 处理自然语言，不发送样例或注册执行工具', async () => {
  const result = { fields: [single, empty] };
  const model = createChatModel({
    model: 'test', apiKey: 'fixture', fetch: async (_, init) => {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.tools, undefined);
      assert.equal(body.response_format.type, 'json_schema');
      assert.doesNotMatch(body.messages[0].content, /DEMO-01/);
      return Response.json({ id: 'local', model: 'test', object: 'chat.completion',
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(result) } }] });
    },
  });
  assert.deepEqual((await run('请核对设备 P-1。', model)).result, result);
});

test('自定义行业只需 JSON，非法配置失败时不创建目录，不复制无关行业', t => {
  const tmp = mkdtempSync(join(tmpdir(), 'profile-test-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const file = join(tmp, 'input.json');
  const target = join(tmp, 'maintenance');
  const build = (config: unknown) => {
    writeFileSync(file, JSON.stringify(config));
    return spawnSync(process.execPath, ['scripts/new.mjs', target, '--profile', file], { encoding: 'utf8' });
  };
  for (const config of [
    { ...profile, fields: [] }, { ...profile, action: 'send' },
    { ...profile, fields: [...profile.fields, { name: 'id', example: '重复' }] },
    { ...profile, fields: [{ name: '字段：注入', example: 'abc' }] },
    { ...profile, fields: [{ name: '故障', example: 'a\nb' }] },
  ]) {
    assert.throws(() => createTextAssistant('test', config), { code: 'INVALID_CONFIG' });
    assert.equal(build(config).status, 1);
    assert.ok(!existsSync(target));
  }
  assert.equal(build(profile).status, 0);
  const copied = readFileSync(join(target, 'examples/profile.json'), 'utf8');
  assert.equal(JSON.parse(copied).title, profile.title);
  assert.doesNotMatch(copied, /货代|售后|采购单号/);
  assert.equal(build(profile).status, 1);
  assert.equal(readFileSync(join(target, 'examples/profile.json'), 'utf8'), copied);
});

test('样本回放区分漏提、多提和执行失败，报告不包含材料', async t => {
  const tmp = mkdtempSync(join(tmpdir(), 'eval-test-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const file = join(tmp, 'cases.json');
  const assistant = createTextAssistant('maintenance', profile);
  const expected = { 设备: ['P-1'], 故障: [] };
  writeFileSync(file, JSON.stringify([
    { text: 'ID: P-1', expected },
    { text: '请核对 P-1', expected },
    { text: 'ID: P-1\n设备: P-2', expected },
    { text: 'ID: P-1\n故障: ' + 'a'.repeat(121), expected },
  ]));
  assert.deepEqual(await evaluate(assistant, file, false), {
    total: 4, matched: 1, failed: 1, missing: 1, unexpected: 1, mismatchRows: [2, 3, 4],
  });
  writeFileSync(file, JSON.stringify([{ text: 'ID: P-1', expected: { 设备: ['P-1'] } }]));
  await assert.rejects(evaluate(assistant, file, false), /INVALID_CASE/);
});
