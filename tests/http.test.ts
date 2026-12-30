import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { duplexPair } from 'node:stream';
import test from 'node:test';
import { createAgentServer, type HttpRuntime } from '../src/http.js';
import { KitError, type Actor, type Task } from '../src/types.js';

const actor: Actor = { id: 'reviewer', roles: ['approve'] };
const task: Task = {
  project: 'demo', id: 'task:1', status: 'waiting', requestKey: 'key.1', agent: 'draft_v1',
  version: '1', createdAt: 1, updatedAt: 2, revision: 1, fingerprint: 'private-fingerprint',
};
const start = { agent: task.agent, requestKey: task.requestKey, input: { topic: '演示' } };

function fixture(overrides: Partial<HttpRuntime> = {}) {
  const calls: unknown[][] = [];
  const runtime: HttpRuntime = {
    async start(...args) { calls.push(['start', ...args]); return task; },
    async get(...args) { calls.push(['get', ...args]); return task; },
    async decide(...args) { calls.push(['decide', ...args]); return task; },
    async cancel(...args) { calls.push(['cancel', ...args]); return task; },
    ...overrides,
  };
  const server = createAgentServer(runtime, (token) => token === 'test-token' ? actor : undefined);
  assert.equal(server.listening, false);
  return { server, calls };
}

// Exercise Node's HTTP parser and response writer without opening a network port.
async function request(server: Server, route: string, data?: unknown, options: {
  authorization?: string; headers?: string[]; type?: string; chunked?: boolean;
} = {}) {
  const { authorization = 'Bearer test-token', headers = [], type = 'application/json', chunked } = options;
  const body = Buffer.isBuffer(data) ? data : Buffer.from(data === undefined ? '' : JSON.stringify(data));
  const head = [
    `${route} HTTP/1.1`, 'Host: localhost', 'Connection: close',
    ...(authorization ? [`Authorization: ${authorization}`] : []),
    ...(data !== undefined && type ? [`Content-Type: ${type}`] : []),
    chunked ? 'Transfer-Encoding: chunked' : `Content-Length: ${body.length}`,
    ...headers, '', '',
  ].join('\r\n');
  const [client, socket] = duplexPair();
  try {
    server.emit('connection', socket);
    client.write(head);
    if (chunked) {
      for (let offset = 0; offset < body.length; offset += 8192) {
        const chunk = body.subarray(offset, offset + 8192);
        client.write(`${chunk.length.toString(16)}\r\n`);
        client.write(chunk);
        client.write('\r\n');
      }
      client.write('0\r\n\r\n');
    } else if (body.length) client.write(body);
    let response = '';
    client.setEncoding('utf8');
    for await (const part of client) response += part;
    const [meta, json] = response.split('\r\n\r\n');
    assert.ok(meta && json);
    assert.match(meta, /Content-Type: application\/json; charset=utf-8/i);
    assert.match(meta, /Cache-Control: no-store/i);
    assert.doesNotMatch(meta, /Access-Control-Allow-/i);
    assert.doesNotMatch(response, /private-fingerprint|private-exception|test-token/);
    return { status: Number(meta.split(' ')[1]), json: JSON.parse(json), meta };
  } finally {
    client.destroy();
    socket.destroy();
  }
}

test('四个端点只透传服务端身份、业务输入和明确的审批选择，不公开内部指纹', async () => {
  const { server, calls } = fixture();
  const decision = { approve: false, revision: 1 };
  const results = [
    await request(server, 'POST /tasks', start, { type: 'application/json; charset=UTF-8' }),
    await request(server, 'GET /tasks/task:1'),
    await request(server, 'POST /tasks/task:1/decision', decision),
    await request(server, 'POST /tasks/task:1/cancel'),
    await request(server, 'POST /tasks/task:1/cancel', {}),
  ];
  const { fingerprint, ...visible } = task;
  for (const result of results) {
    assert.equal(result.status, 200);
    assert.deepEqual(result.json, { task: visible });
  }
  assert.equal(task.fingerprint, fingerprint);
  assert.deepEqual(calls, [
    ['start', task.agent, start.input, { actor, requestKey: task.requestKey }],
    ['get', task.id, actor],
    ['decide', task.id, { actor, ...decision }],
    ['cancel', task.id, actor], ['cancel', task.id, actor],
  ]);
});

test('只接受合法会话编号，身份与渠道隔离范围不能从请求体指定', async () => {
  const { server, calls } = fixture();
  for (const invalid of [{ sessionId: '' }, { sessionId: ' ' }, { sessionId: 1 }, { memoryScope: 'group' },
    { memory: { facts: [] } }, { planning: { tools: [] } }])
    assert.equal((await request(server, 'POST /tasks', { ...start, ...invalid })).status, 400);
  assert.equal((await request(server, 'POST /tasks', { ...start, sessionId: 'chat.1' })).status, 200);
  assert.deepEqual(calls, [['start', start.agent, start.input, { actor, requestKey: start.requestKey, sessionId: 'chat.1' }]]);
});

test('拒绝无效、缺失或重复的 Bearer 认证，以及跨域和未声明路由', async () => {
  const { server, calls } = fixture();
  for (const options of [
    { authorization: '' }, { authorization: 'Basic test-token' }, { authorization: 'Bearer wrong' },
    { headers: ['Authorization: Bearer test-token'] }, { headers: ['Cookie: token=test-token'], authorization: '' },
  ]) {
    const result = await request(server, 'GET /tasks/task:1', undefined, options);
    assert.equal(result.status, 401);
    assert.match(result.meta, /WWW-Authenticate: Bearer/i);
    assert.deepEqual(result.json, { error: 'FORBIDDEN' });
  }
  for (const origin of ['Origin: https://external.invalid', 'Origin: null', 'Sec-Fetch-Site: cross-site'])
    assert.equal((await request(server, 'POST /tasks', start, { headers: [origin] })).status, 403);
  for (const route of ['GET /tasks', 'GET /tasks/..', 'GET /tasks/1?roles=admin', 'GET /tasks/x/decision',
    'OPTIONS /tasks', 'POST /tasks/task:1/approve', 'POST /admin'])
    assert.equal((await request(server, route)).status, 404);
  assert.deepEqual(calls, []);
});

test('严格校验参数和 UTF-8 JSON，拒绝附带身份、角色、动作或替代审批数据', async () => {
  const { server, calls } = fixture();
  for (const data of [
    {}, null, [], { ...start, agent: 'a b' }, { ...start, input: undefined },
    { ...start, requestKey: 'a'.repeat(129) }, { ...start, roles: ['admin'] }, { ...start, actor },
    Buffer.from('{'), Buffer.from([0xff]),
  ]) assert.equal((await request(server, 'POST /tasks', data)).status, 400);
  for (const type of ['', 'text/plain', 'application/json; charset=latin1'])
    assert.equal((await request(server, 'POST /tasks', start, { type })).status, 415);
  for (const data of [
    { revision: 1 }, { approve: true }, { approve: 'false', revision: 1 },
    { approve: true, revision: 0.3 }, { approve: false, revision: -1 },
    { approve: true, revision: 1, actor }, { approve: true, revision: 1, payload: {} },
  ]) assert.equal((await request(server, 'POST /tasks/task:1/decision', data)).status, 400);
  assert.equal((await request(server, 'POST /tasks/task:1/cancel', { actor })).status, 400);
  assert.equal((await request(server, 'GET /tasks/task:1', { roles: ['admin'] })).status, 400);
  assert.deepEqual(calls, []);
});

test('按字节限制 64 KiB，同时覆盖已声明长度和分块传输', async () => {
  const { server, calls } = fixture();
  const base = { ...start, input: '汉' };
  const padding = 65536 - Buffer.byteLength(JSON.stringify(base));
  const exact = { ...base, input: base.input + 'a'.repeat(padding) };
  const over = { ...exact, input: exact.input + 'b' };
  assert.equal((await request(server, 'POST /tasks', exact)).status, 200);
  for (const chunked of [false, true]) {
    const result = await request(server, 'POST /tasks', over, { chunked });
    assert.equal(result.status, 413);
    assert.deepEqual(result.json, { error: 'INVALID_INPUT' });
  }
  assert.equal(calls.length, 1);
});

test('只返回受支持的 KitError 错误码，运行时异常内容不进入响应', async () => {
  for (const [error, status, code] of [
    [new KitError('USER_LIMIT'), 429, 'USER_LIMIT'], [new KitError('BUSY'), 429, 'BUSY'],
    [new KitError('CONFLICT'), 409, 'CONFLICT'], [new KitError('FORBIDDEN'), 403, 'FORBIDDEN'],
    [new KitError('NOT_FOUND'), 404, 'NOT_FOUND'], [new KitError('TIMEOUT'), 504, 'TIMEOUT'],
    [new Error('private-exception'), 500, 'INTERNAL_ERROR'],
    [{ code: 'FORBIDDEN', message: 'private-exception' }, 500, 'INTERNAL_ERROR'],
  ] as const) {
    const { server } = fixture({ async get() { throw error; } });
    const result = await request(server, 'GET /tasks/task:1');
    assert.equal(result.status, status);
    assert.deepEqual(result.json, { error: code });
  }
});
