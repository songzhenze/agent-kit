import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadProfile, templates } from './profiles.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (file) => readFile(join(root, file), 'utf8');

async function create(path, ...args) {
  if (path === '--list' && !args.length) {
    for (const key of templates) console.log(key, (await loadProfile('--template', key)).title);
    return;
  }
  if (!path || path.startsWith('--') || ![0, 2].includes(args.length))
    throw new Error('示例命令 pnpm new ../my-agent [--template freight | --profile ./profile.json]');
  const profile = args.length ? await loadProfile(...args) : undefined;
  const target = resolve(path);
  const name = basename(target);
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name) || name.length > 64)
    throw new Error('目录名限 64 位，使用小写字母、数字和短横线，以字母开头。');
  // mkdir is intentionally exclusive. Never merge into or overwrite an existing project.
  await mkdir(target);
  for (const dir of ['src', 'src/channels', 'examples', 'tests']) await mkdir(join(target, dir));
  const save = (path, content) => writeFile(join(target, path), content, { flag: 'wx' });
  for (const file of [
    'src/types.ts', 'src/graph.ts', 'src/ledger.ts', 'src/limits.ts', 'src/spend.ts', 'src/model.ts', 'src/http.ts',
    'tests/protection.test.ts',
    'src/desktop.ts', 'src/agent-desktop.ts', 'examples/desktop.ts', 'tests/desktop.test.ts',
    'src/collaboration.ts', 'examples/dispatch.ts', 'tests/collaboration.test.ts',
    'src/generation.ts', 'src/memory.ts', 'examples/react.ts', 'tests/planning.test.ts', 'tests/memory.test.ts',
    'src/trace.ts', 'src/knowledge.ts', 'src/retrieval.ts', 'examples/rag.ts', 'tests/rag.test.ts',
    'src/channels/types.ts', 'src/channels/text.ts', 'src/channels/store.ts', 'src/channels/router.ts',
    'src/channels/wecom.ts', 'src/channels/client.ts', 'examples/draft.ts', 'examples/bot.ts',
    'tests/channels.test.ts', 'tests/wecom.test.ts',
    'src/index.ts', 'src/runtime.ts', 'src/storage.ts', 'src/service.ts', 'src/profile.ts', 'src/assistant.ts',
    'pnpm-lock.yaml', 'tsconfig.json', '.env.example', '.gitignore', '.dockerignore', 'Dockerfile',
  ]) await copyFile(join(root, file), join(target, file));
  await copyFile(join(root, 'docs/operations.md'), join(target, 'OPERATIONS.md'));
  await copyFile(join(root, 'docs/wecom.md'), join(target, 'WECOM.md'));
  const starter = profile ? 'starter/assistant/' : 'starter/';
  if (profile) {
    await save('examples/profile.json', JSON.stringify(profile, null, 2) + '\n');
    const sample = profile.fields.map(f => f.name + '：' + f.example).join('\n');
    const expected = Object.fromEntries(profile.fields.map(f => [f.name, [f.example]]));
    const missing = Object.fromEntries(profile.fields.map(f => [f.name, []]));
    const first = profile.fields[0];
    await save('tests/cases.json', JSON.stringify([
      { text: sample, expected },
      { text: '此处没有带标签的材料。', expected: missing },
      { text: first.name + '：A\n' + (first.aliases[0] ?? first.name) + ': B',
        expected: { ...missing, [first.name]: ['A', 'B'] } },
    ], null, 2) + '\n');
    await copyFile(join(root, 'examples/evaluate.ts'), join(target, 'examples/evaluate.ts'));
    await copyFile(join(root, starter + 'eval.ts'), join(target, 'examples/eval.ts'));
    await copyFile(join(root, 'src/mcp.ts'), join(target, 'src/mcp.ts'));
    await save('examples/mcp.ts', (await read(starter + 'mcp.ts')).replaceAll('starter-agent', name));
    await save('openclaw.example.json', JSON.stringify({
      mcp: { servers: { [name]: { command: 'node', args: ['/absolute/path/to/' + name + '/dist/examples/mcp.js'],
        toolFilter: { include: ['review_text'] } } } },
    }, null, 2) + '\n');
    await save('activepieces.example.json', JSON.stringify({
      method: 'POST', url: 'http://127.0.0.1:4380/tasks', headers: { 'Content-Type': 'application/json' },
      queryParams: {}, authType: 'BEARER_TOKEN', body_type: 'json',
      body: { data: { agent: name, requestKey: 'sample-1', input: {
        text: sample,
      } } },
      timeout: 25, followRedirects: false, failureMode: 'continue_all',
    }, null, 2) + '\n');
    await copyFile(join(root, 'examples/assist.ts'), join(target, 'examples/assist.ts'));
    await copyFile(join(root, 'examples/page.ts'), join(target, 'examples/page.ts'));
    await save('WORKFLOW.md', (await read('docs/workflow-brief.md'))
      .replace('[架构提案](delivery-architecture.md)', '客户现有工作方式'));
  }
  for (const file of ['wecom.ts', 'agent.ts', 'demo.ts', 'server.ts', 'agent.test.ts']) {
    const content = (await read((file === 'server.ts' ? 'starter/' : starter) + file)).replaceAll('starter-agent', name);
    await save(file.endsWith('.test.ts') ? 'tests/' + file : 'examples/' + file,
      file.endsWith('.test.ts') ? content.replace("from './agent.js'", "from '../examples/agent.js'") : content);
  }
  const pkg = JSON.parse(await read('package.json'));
  pkg.name = name;
  pkg.description = 'Standalone Agent project';
  if (profile) {
    pkg.scripts.assist = pkg.scripts.demo;
    pkg.scripts.eval = 'pnpm run build && node --env-file-if-exists=.env dist/examples/eval.js';
  } else delete pkg.scripts.assist;
  delete pkg.scripts.studio;
  delete pkg.scripts.benchmark;
  delete pkg.scripts.new;
  delete pkg.scripts['verify:starter'];
  delete pkg.scripts['verify:desktop'];
  delete pkg.scripts['verify:wecom'];
  await save('package.json', JSON.stringify(pkg, null, 2) + '\n');
  await save('README.md', (await read(starter + 'README.md'))
    .replaceAll('starter-agent', name).replaceAll('../docs/operations.md', 'OPERATIONS.md'));
  console.log('已创建独立项目', target);
  console.log('进入项目后运行 pnpm install --frozen-lockfile && pnpm test && pnpm demo');
}
create(...process.argv.slice(2)).catch((error) => {
  console.error(error.code === 'EEXIST' ? '目标已存在，未覆盖。' : error.message);
  process.exitCode = 1;
});
