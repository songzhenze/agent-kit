import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { assertPrivateTracing, createChatModel, fakeModel } from '../src/model.js';
import { KitError, type ModelRequest } from '../src/types.js';

const options = { model: 'qwen-plus', apiKey: 'fixture-private-key' };
const request: ModelRequest = {
  system: 'Extract one title.',
  input: { text: 'private-source' },
  schema: z.strictObject({ title: z.string() }),
  maxTokens: 153,
  signal: new AbortController().signal,
};
const value = { title: '审批草稿' };
const json = { role: 'assistant', content: JSON.stringify(value) };
const tool = { id: 'call_1', type: 'function', function: { name: 'result', arguments: json.content } };
const calls = { role: 'assistant', content: null, tool_calls: [tool] };

function completion(message: object, finish = 'stop', usage?: unknown) {
  return Response.json({
    id: 'example',
    object: 'chat.completion',
    model: options.model,
    choices: [{ index: 0, finish_reason: finish, message }],
    usage,
  });
}

function code(expected: KitError['code']) {
  return (e: unknown) => {
    assert.ok(e instanceof KitError);
    assert.equal(e.code, expected);
    assert.equal(e.message, expected);
    assert.equal(e.cause, undefined);
    assert.doesNotMatch(JSON.stringify(e), /fixture-private|private-source|upstream-error/);
    return true;
  };
}

test('OpenAI 与兼容接口只接受 HTTPS 或本机 HTTP，配置错误不发请求', () => {
  const fetch = async () => { throw new Error('Network disabled'); };
  for (const baseURL of [
    'https://model.example/v1', 'http://127.0.0.1:8000/v1', 'http://localhost:8080', 'http://[::1]:8080/v1',
  ]) assert.equal(createChatModel({ ...options, fetch, baseURL }).name, options.model);
  for (const change of [
    { apiKey: ' ' }, { model: '\n' }, { model: options.apiKey }, { apiKey: 'bad\nkey' },
    ...[
      '', 'model.example', 'http://localhost.invalid', 'http://127.invalid',
      'http://model.example/v1', 'file:///private', 'https://user:pass@model.example/v1',
      'https://model.example/v1?apiKey=fixture-private-key', 'https://model.example/v1#fragment',
    ].map((baseURL) => ({ baseURL })),
  ]) assert.throws(() => createChatModel({ ...options, fetch, ...change }), code('INVALID_CONFIG'));
});

test('真实 ChatOpenAI 通过注入的 fetch 发送 JSON Schema，返回结构化对象与准确用量', async (t) => {
  const fetch = t.mock.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
    completion(json, 'stop', { prompt_tokens: 0, completion_tokens: 11, total_tokens: 11 }));
  const model = createChatModel({ ...options, fetch, baseURL: 'https://model.example/compatible/v1/' });
  assert.deepEqual(await model.generate(request), { value, usage: { inputTokens: 0, outputTokens: 11 } });
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(JSON.stringify(model), '{"name":"qwen-plus"}');
  const [url, init] = fetch.mock.calls[0]!.arguments;
  assert.equal(String(url), 'https://model.example/compatible/v1/chat/completions');
  assert.equal(init?.method, 'POST');
  assert.equal(init?.redirect, 'error');
  assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ' + options.apiKey);
  const body = JSON.parse(String(init?.body));
  assert.equal(body.model, options.model);
  assert.equal(body.store, false);
  assert.equal(body.stream, false);
  assert.equal(body.max_tokens, request.maxTokens);
  assert.deepEqual(body.messages, [
    { role: 'system', content: request.system },
    { role: 'user', content: JSON.stringify(request.input) },
  ]);
  assert.equal(body.response_format.type, 'json_schema');
  assert.equal(body.response_format.json_schema.schema.properties.title.type, 'string');
  assert.equal(body.tools, undefined);
});

test('functionCalling 仅用于提取结果，支持未上报用量的模型，拒绝额外工具调用', async (t) => {
  const fetch = t.mock.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
    completion(calls, 'tool_calls'));
  const model = createChatModel({ ...options, fetch, method: 'functionCalling' });
  assert.deepEqual(await model.generate(request), { value });
  const [url, init] = fetch.mock.calls[0]!.arguments;
  assert.equal(String(url), 'https://api.openai.com/v1/chat/completions');
  const body = JSON.parse(String(init?.body));
  assert.equal(body.tools.length, 1);
  assert.equal(body.tools[0].function.name, 'result');
  assert.equal(body.tool_choice.function.name, 'result');
  assert.equal(body.response_format, undefined);
  for (const tool_calls of [
    [tool, { ...tool, id: 'call_2' }],
    [{ ...tool, function: { ...tool.function, name: 'unexpected' } }],
    [{ ...tool, function: { ...tool.function, arguments: '{"title":11}' } }],
  ]) {
    const other = createChatModel({
      ...options, method: 'functionCalling',
      fetch: async () => completion({ ...calls, tool_calls }, 'tool_calls'),
    });
    await assert.rejects(other.generate(request), code('INVALID_OUTPUT'));
  }
});

test('模型拒答、截断、格式不符或无效 token 用量不会流出', async () => {
  for (const response of [
    completion({ ...json, refusal: 'upstream-error' }),
    completion(json, 'length'),
    completion({ ...json, content: 'upstream-error' }),
    completion({ ...json, content: '{"title":false}' }),
    completion(json, 'stop', { prompt_tokens: -1, completion_tokens: 3 }),
    completion(json, 'stop', { prompt_tokens: 5 }),
    Response.json({ choices: [] }),
  ]) {
    const model = createChatModel({ ...options, fetch: async () => response });
    await assert.rejects(model.generate(request), code('INVALID_OUTPUT'));
  }
});

test('服务端错误与网络错误不重试，不泄露上游原文或凭据', async (t) => {
  for (const status of [0, 401, 429, 500, 502, 503, 504]) {
    const fetch = t.mock.fn(async () => {
      if (!status) throw new Error('upstream-error ' + options.apiKey);
      return Response.json({ error: { message: 'upstream-error private-source' } }, { status });
    });
    const model = createChatModel({ ...options, fetch });
    await assert.rejects(model.generate(request), code([429, 502, 503, 504].includes(status) ? 'MODEL_BUSY' : 'MODEL_ERROR'));
    assert.equal(fetch.mock.callCount(), 1);
  }
});

test('调用前取消不发请求，调用中取消能传递至底层 fetch', async (t) => {
  const controller = new AbortController();
  let observed = false;
  const fetch = t.mock.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    controller.abort(new Error('private-source'));
    observed = init?.signal?.aborted === true;
    return completion(json);
  });
  const model = createChatModel({ ...options, fetch });
  await assert.rejects(model.generate({ ...request, signal: AbortSignal.abort() }), code('MODEL_ERROR'));
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(model.generate({ ...request, signal: controller.signal }), code('MODEL_ERROR'));
  assert.equal(observed, true);
  assert.equal(fetch.mock.callCount(), 1);
});

test('显式拒绝会记录原文的全局追踪与调试开关', async (t) => {
  const fetch = t.mock.fn(async () => completion(json));
  const model = createChatModel({ ...options, fetch });
  for (const key of ['LANGCHAIN_VERBOSE', 'LANGSMITH_TRACING', 'LANGCHAIN_TRACING_V2']) {
    const previous = process.env[key];
    try {
      process.env[key] = 'true';
      assert.throws(assertPrivateTracing, code('INVALID_CONFIG'));
      await assert.rejects(model.generate(request), code('INVALID_CONFIG'));
    } finally {
      if (previous == null) delete process.env[key];
      else process.env[key] = previous;
    }
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('离线模型接受同步和异步答案，生成稳定估算，业务校验交给运行时', async () => {
  const sync = fakeModel(() => value);
  const asyncModel = fakeModel(async () => value);
  const reply = await sync.generate(request);
  assert.deepEqual(reply.value, value);
  assert.deepEqual(reply, await asyncModel.generate(request));
  assert.ok(reply.usage && reply.usage.inputTokens > 0 && reply.usage.outputTokens > 0);
  const invalid = fakeModel(() => ({ unexpected: 1 }));
  assert.deepEqual((await invalid.generate(request)).value, { unexpected: 1 });
  const failed = fakeModel(() => { throw new Error('private-source'); });
  await assert.rejects(failed.generate(request), code('MODEL_ERROR'));
});
