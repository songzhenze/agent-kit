// Optional component check. Use a fresh built-in sample project, never a customer checkout.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createAgentServer, createRuntime, createTextAssistant } from '../dist/src/index.js';

const [dir, openclaw, pieces] = process.argv.slice(2);
if (!dir || !openclaw || !pieces) throw new Error('需要已构建的货代示例目录、OpenClaw 入口和 HTTP 节点安装目录');
const read = async name => JSON.parse(await readFile(join(dir, name), 'utf8'));
const profile = await read('examples/profile.json');
assert.deepEqual(profile, JSON.parse(await readFile(new URL('../profiles/freight.json', import.meta.url), 'utf8')));
const { name } = await read('package.json');
const { agent, offline, sample } = createTextAssistant(name, profile);
const { http } = createRequire(pathToFileURL(resolve(pieces, 'package.json')))('@activepieces/piece-http');
const host = '127.0.0.1';
const port = server => server.address().port;
const runtime = createRuntime({ project: name, model: offline });
runtime.register(agent);
const token = randomUUID();
const api = createAgentServer(runtime, key => key === token ? { id: 'test-user', roles: ['run'] } : undefined);
const home = await mkdtemp(join(tmpdir(), 'kit-platforms-'));
const tool = name + '__review_text';
let calls = 0;
let expected;
let failure;

// Script only the provider. OpenClaw itself must discover, call and return the stdio tool.
const model = createServer(async (req, res) => {
  try {
    assert.equal(req.url, '/v1/chat/completions');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    assert.ok(++calls <= 2);
    const tools = body.tools.map(t => t.function.name);
    assert.deepEqual(tools, [tool]);
    if (calls === 2) {
      const data = body.messages.find(m => m.role === 'tool')?.content;
      const text = typeof data === 'string' ? data : data.map(part => part.text).join('');
      // OpenClaw prefixes the serialized MCP structured result when forwarding it to the provider.
      assert.deepEqual(JSON.parse(text.replace(/^structuredContent:\s*/, '')), expected);
    }
    const delta = calls === 1 ? { tool_calls: [{ index: 0, id: 'call_1', type: 'function',
      function: { name: tool, arguments: JSON.stringify({ text: sample }) } }] } : { content: 'KIT_OK' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({
      id: 'probe' + calls, created: Math.floor(Date.now() / 1000), model: body.model, object: 'chat.completion.chunk',
      choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n');
    chunk({ role: 'assistant' });
    chunk(delta);
    chunk({}, calls === 1 ? 'tool_calls' : 'stop');
    res.end('data: [DONE]\n\n');
  } catch (error) {
    failure ??= error;
    res.writeHead(400).end();
  }
});

try {
  for (const server of [api, model]) {
    server.listen(0, host);
    await once(server, 'listening');
  }
  const props = await read('activepieces.example.json');
  assert.equal(props.url, 'http://127.0.0.1:4380/tasks');
  assert.equal(props.body.data.input.text, sample);
  const action = http.actions().send_request;
  async function invoke() {
    const result = await action.run({ propsValue: { ...props, url: 'http://' + host + ':' + port(api) + '/tasks',
      authFields: { token } } });
    assert.equal(result.status, 200);
    assert.equal(result.body.task.status, 'succeeded');
    return result.body.task;
  }
  const task = await invoke();
  assert.deepEqual(await invoke(), task);
  expected = task.result;
  assert.deepEqual(expected.fields.map(f => f.candidates), profile.fields.map((f, i) => [{ value: f.example, line: i + 1 }]));
  console.log('Activepieces HTTP 节点已取得字段和行号，重复事件复用任务。');

  const { mcp } = await read('openclaw.example.json');
  mcp.servers[name].command = process.execPath;
  mcp.servers[name].args = [resolve(dir, 'dist/examples/mcp.js')];
  const config = join(home, 'openclaw.json');
  await writeFile(config, JSON.stringify({
    mcp, gateway: { mode: 'local' }, logging: { file: join(home, 'agent.log') },
    plugins: { allow: ['openai'], slots: { memory: 'none' } },
    update: { checkOnStart: false }, memory: { search: { enabled: false } },
    tools: { allow: [tool], toolSearch: false },
    agents: { defaults: { skipBootstrap: true, workspace: home, model: { primary: 'fixture/reader' } } },
    models: { providers: { fixture: { baseUrl: 'http://' + host + ':' + port(model) + '/v1',
      api: 'openai-completions', auth: 'none', models: [{ id: 'reader', name: 'Reader', input: ['text'],
        contextWindow: 128000, maxTokens: 4096 }] } } },
  }));
  const cli = (...args) => promisify(execFile)(process.execPath, [resolve(openclaw), ...args], {
    cwd: home, timeout: 60000, env: {
      HOME: home, OPENCLAW_HOME: home, OPENCLAW_STATE_DIR: home, OPENCLAW_CONFIG_PATH: config,
      PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
    },
  });
  const probe = JSON.parse((await cli('mcp', 'probe', name, '--json')).stdout);
  assert.deepEqual(probe.tools, [tool]);
  const response = await cli('agent', '--local', '--agent', 'main', '--message', sample, '--json')
    .catch(error => { throw failure ?? new Error('OpenClaw 执行失败，退出码 ' + error.code); });
  if (failure) throw failure;
  assert.equal(calls, 2);
  assert.match(response.stdout, /KIT_OK/);
  console.log('OpenClaw 已发现并调用唯一的 MCP 工具，和 Activepieces 的结果一致。');
} finally {
  for (const server of [api, model]) server.close();
  await runtime.close();
  await rm(home, { recursive: true, force: true, maxRetries: 3 });
}
