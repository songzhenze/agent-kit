import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { loadProfile, templates } from './profiles.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const node = process.execPath;
const prefix = resolve(dirname(node), '..');
const host = '127.0.0.1';
const aborted = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => aborted.abort());

// No ambient credentials, tracing flags, database URLs or parent project's command shims.
const env = {
  ...Object.fromEntries(['HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'SystemRoot', 'PNPM_HOME', 'XDG_DATA_HOME']
    .filter((key) => process.env[key]).map((key) => [key, process.env[key]])),
  PATH: process.env.PATH.split(delimiter).filter((path) => !path.includes('node_modules')).join(delimiter),
  CI: 'true', COREPACK_ENABLE_NETWORK: '0', npm_config_offline: 'true', MODEL_MODE: 'offline',
  // Do not let native install hooks download prebuilds. Prefer local Node headers.
  npm_config_build_from_source: 'true',
  ...(existsSync(join(prefix, 'include/node/node.h')) && { npm_config_nodedir: prefix }),
};

function run(file, args, cwd, extra = {}, stdin = 'ignore') {
  aborted.signal.throwIfAborted();
  const child = spawn(file, args, {
    cwd, env: { ...env, ...extra }, stdio: [stdin, 'pipe', 'pipe'], windowsHide: true,
  });
  const running = () => child.exitCode === null && child.signalCode === null;
  let killTimer;
  const stop = () => {
    if (!running() || killTimer) return;
    child.kill('SIGTERM');
    killTimer = setTimeout(() => { if (running()) child.kill('SIGKILL'); }, 5000);
  };
  const timer = setTimeout(stop, 180_000);
  aborted.signal.addEventListener('abort', stop, { once: true });
  const closed = new Promise((resolve) => {
    child.on('error', () => {}); // close follows spawn failures; never print child arguments.
    child.once('close', (code) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      aborted.signal.removeEventListener('abort', stop);
      resolve(code);
    });
  });
  child.stderr.resume();
  return { child, stop, closed };
}

async function command(file, args, cwd, expected = 0) {
  const { child, closed } = run(file, args, cwd);
  child.stdout.resume();
  assert.equal(await closed, expected);
}

async function inspect(target, name, profile) {
  const read = (file) => readFile(join(target, file), 'utf8');
  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.name, name);
  assert.ok(pkg.scripts.wecom && pkg.scripts['demo:wecom'] && pkg.scripts['demo:react']);
  assert.ok((await read('README.md')).includes('pnpm demo:react'));
  assert.ok((await read('OPERATIONS.md')).includes('agent_kit_memory'));
  assert.ok(pkg.scripts['demo:rag'] && (await read('README.md')).includes('pnpm demo:rag'));
  assert.ok(pkg.scripts['demo:desktop'] && !pkg.scripts['verify:desktop']);
  assert.ok((await read('README.md')).includes('pnpm demo:desktop'));
  assert.ok(pkg.scripts['demo:multi-agent'] && (await read('README.md')).includes('pnpm demo:multi-agent'));
  assert.ok((await read('OPERATIONS.md')).includes('agent_kit_knowledge'));
  assert.ok((await read('OPERATIONS.md')).includes('AGENT_DAILY_COST'));
  assert.ok((await read('README.md')).includes('(WECOM.md)'));
  assert.ok((await read('WECOM.md')).includes('WECOM_BOT_ID'));
  assert.ok(!pkg.scripts.studio && !pkg.scripts.benchmark);
  assert.ok(!pkg.scripts.new && !pkg.scripts['verify:starter'] && !pkg.scripts['verify:wecom']);
  assert.equal(!!pkg.scripts.assist, !!profile);
  if (profile) {
    assert.deepEqual(JSON.parse(await read('examples/profile.json')), profile);
    assert.ok((await read('README.md')).includes('(WORKFLOW.md)'));
    assert.ok(!(await read('WORKFLOW.md')).includes('delivery-architecture.md'));
    const { mcp } = JSON.parse(await read('openclaw.example.json'));
    assert.deepEqual(Object.keys(mcp.servers), [name]);
    assert.deepEqual(mcp.servers[name].toolFilter.include, ['review_text']);
    assert.equal(JSON.parse(await read('activepieces.example.json')).body.data.agent, name);
  }
  for (const version of Object.values({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.devDependencies }))
    assert.match(version, /^[~^]?\d+\.\d+\.\d+$/);
  assert.doesNotMatch(await read('pnpm-lock.yaml'), /\b(?:file|link|workspace|https?|git\+https):/);
  assert.ok((await read('README.md')).includes('(OPERATIONS.md)'));
  assert.match(await read('OPERATIONS.md'), /recover/);
  const example = await read('.env.example');
  assert.match(example, /^AGENT_USER_PER_MINUTE=20$/m);
  assert.match(example, /^AGENT_USER_CONCURRENCY=3$/m);
  assert.ok((await read('examples/server.ts')).includes("configuredLimits('shared')"));
  assert.ok((await read('examples/bot.ts')).includes("configuredLimits('member')"));
  assert.ok((await read('src/spend.ts')).includes('agent_kit_spend'));
  assert.ok((await read('tests/protection.test.ts')).includes('daily_warning'));
  for (const key of ['RUN_TOKEN', 'REVIEW_TOKEN', 'MODEL_API_KEY', 'DATABASE_URL', 'WECOM_BOT_SECRET',
    'AGENT_MAX_TOTAL_TOKENS', 'AGENT_MAX_COST', 'AGENT_DAILY_COST', 'AGENT_INPUT_PER_MILLION', 'AGENT_OUTPUT_PER_MILLION',
    'WECOM_BOT_ID', 'WECOM_WEBHOOK_KEY', 'WECOM_RUN_USERS', 'WECOM_REVIEW_USER', 'WECOM_GROUP_IDS', 'WECOM_BOT_NAME'])
    assert.match(example, new RegExp('^' + key + '=$', 'm'));
  const files = await readdir(target, { recursive: true, withFileTypes: true });
  for (const entry of files) {
    const file = relative(target, join(entry.parentPath, entry.name)).split(sep).join('/');
    assert.ok(!entry.isSymbolicLink());
    if (entry.isDirectory()) {
      assert.ok(['src', 'src/channels', 'tests', 'examples'].includes(file));
      continue;
    }
    assert.ok(entry.isFile());
    const additions = ['examples/profile.json', 'tests/cases.json', 'WORKFLOW.md', 'openclaw.example.json', 'activepieces.example.json'];
    if (!(profile && additions.includes(file)))
      assert.match(file, /^(?:(?:src(?:\/channels)?|tests|examples)\/[\w.-]+\.ts|(?:README\.md|WECOM\.md|OPERATIONS\.md|package\.json|pnpm-lock\.yaml|tsconfig\.json|Dockerfile|\.env\.example|\.gitignore|\.dockerignore|LICENSE(?:\.md)?))$/);
    const text = await read(file);
    assert.ok(!text.includes(root) && !text.includes('@chugou/agent-kit'));
    assert.doesNotMatch(text, /-----BEGIN [^-]*PRIVATE KEY|\b(?:sk-|ghp_)[\w-]{20,}/);
    assert.doesNotMatch(text, /(?:from\s+|import\s*\(?)['"](?:\.\.\/\.\.\/|\/|https?:|file:)/);
  }
}

function expectedFields(profile) {
  return { fields: profile.fields.map(({ name, example }, i) => ({
    name, status: '待核对', candidates: [{ value: example, line: i + 1 }],
  })) };
}

async function checkMCP(target, profile) {
  const { child, closed, stop } = run(node, ['dist/examples/mcp.js'], target, { MODEL_MODE: 'live' }, 'pipe');
  const responses = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function request(method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    const packet = JSON.parse((await responses.next()).value);
    assert.equal(packet.id, id);
    return packet;
  }
  try {
    const init = await request('initialize', { protocolVersion: '2025-11-25', capabilities: {},
      clientInfo: { name: 'starter-check', version: '1.0.0' } });
    assert.ok(init.result.capabilities.tools);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const { tools } = (await request('tools/list', {})).result;
    assert.deepEqual(tools.map(t => t.name), ['review_text']);
    assert.equal(tools[0].annotations.readOnlyHint, true);
    const text = profile.fields.map(f => f.name + '：' + f.example).join('\n');
    const call = (args) => request('tools/call', { name: 'review_text', arguments: args });
    const { result } = await call({ text });
    assert.deepEqual(result.structuredContent, expectedFields(profile));
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    for (const args of [{ text, actor: 'reviewer' }, { text: ' ' }, { text, path: 'other' }]) {
      const denied = await call(args);
      assert.ok(denied.error || denied.result?.isError);
    }
    child.stdin.end();
    assert.equal(await closed, 0);
  } finally { stop(); await closed; }
}

async function checkHTTP(target, name, profile) {
  const payload = profile ? JSON.parse(await readFile(join(target, 'activepieces.example.json'), 'utf8')).body.data
    : { agent: name, requestKey: 'verify-1', input: { text: '离线验收' } };
  const token = randomBytes(32).toString('hex');
  const review = randomBytes(32).toString('hex');
  const { child, closed, stop } = run(node, ['dist/examples/server.js'], target, {
    HOST: host, PORT: '0', RUN_TOKEN: token, REVIEW_TOKEN: review, DATA_DIR: join(target, 'data'),
  });
  let log = '';
  const ready = Promise.withResolvers();
  const timer = setTimeout(() => ready.reject(new Error('timeout')), 15_000);
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    log += chunk;
    const match = /^Agent HTTP listening 127\.0\.0\.1 (\d+)\r?\n/m.exec(log);
    if (match) ready.resolve(Number(match[1]));
  });
  closed.then(() => ready.reject(new Error('server exited')));
  try {
    const port = await ready.promise;
    assert.ok(port > 0 && port <= 65535);
    const url = 'http://' + host + ':' + port + '/tasks';
    async function post(bearer, expected) {
      const response = await fetch(url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.any([aborted.signal, AbortSignal.timeout(5000)]),
        headers: { 'Content-Type': 'application/json', ...(bearer && { Authorization: 'Bearer ' + bearer }) },
        body: JSON.stringify(payload),
      });
      assert.equal(response.status, expected);
      const text = await response.text();
      assert.ok(!text.includes(token) && !text.includes(review));
      return JSON.parse(text);
    }
    assert.equal((await post(undefined, 401)).error, 'FORBIDDEN');
    const { task } = await post(token, 200);
    assert.ok(task.id && !('fingerprint' in task));
    assert.equal(task.status, 'succeeded');
    assert.deepEqual(task.result, profile ? expectedFields(profile) : { summary: '离线验收' });
    assert.deepEqual((await post(token, 200)).task, task);
    assert.ok(!log.includes(token) && !log.includes(review));
  } finally {
    clearTimeout(timer);
    stop();
    await closed;
  }
  assert.equal(await closed, 0);
}

let phase = '创建临时目录';
async function verify(template) {
  const temporary = await mkdtemp(join(tmpdir(), 'agent-kit-verify-'));
  const name = template ? template + '-assistant' : 'sample-agent';
  const target = join(temporary, name);
  try {
    const generate = ['scripts/new.mjs', target];
    let profile;
    if (template) {
      profile = await loadProfile('--template', template);
      generate.push('--template', template);
    }
    phase = '生成独立项目并检查文件与依赖';
    await command(node, generate, root);
    await inspect(target, name, profile);
    phase = '确认已有项目不会被覆盖';
    const readme = join(target, 'README.md');
    await writeFile(readme, 'keep-me');
    await command(node, generate, root, 1);
    assert.equal(await readFile(readme, 'utf8'), 'keep-me');
    console.log(name, '已独立生成，文件和依赖检查通过，重复生成未覆盖原文件。');
    for (const args of [['install', '--offline', '--frozen-lockfile'], ['test'], ['demo'], ['demo:react'], ['demo:desktop'], ['demo:multi-agent'], ['demo:rag'], ['demo:wecom']]) {
      phase = 'pnpm ' + args.join(' ');
      await command('pnpm', args, target);
      console.log(phase + ' 通过。');
    }
    phase = '离线 HTTP 回环验收';
    await checkHTTP(target, name, profile);
    console.log('HTTP 401、200、重复事件复用原任务及服务正常退出均通过。');
    if (profile) {
      phase = '行业样本回放';
      await command('pnpm', ['eval'], target);
      console.log(phase + ' 通过。');
      phase = 'MCP 协议、工具白名单和只读调用';
      await checkMCP(target, profile);
      console.log(phase + ' 通过。');
    }
  } finally {
    await rm(temporary, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function main() {
  for (const template of [undefined, ...templates]) await verify(template);
}

main().catch(() => {
  // Subprocess output and assertion operands may contain tokens or other private data.
  console.error('验收失败，当前步骤为 ' + phase + '。请检查 Node 版本、离线依赖缓存及本机回环权限。');
  process.exitCode = 1;
});
