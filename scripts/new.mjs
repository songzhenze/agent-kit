import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (file) => readFile(join(root, file), 'utf8');

async function create(path) {
  if (!path || process.argv.length !== 3) throw new Error('示例命令 pnpm new ../my-agent');
  const target = resolve(path);
  const name = basename(target);
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name) || name.length > 64)
    throw new Error('目录名限 64 位，使用小写字母、数字和短横线，以字母开头。');
  // mkdir is intentionally exclusive. Never merge into or overwrite an existing project.
  await mkdir(target);
  for (const dir of ['src', 'src/channels', 'examples', 'tests']) await mkdir(join(target, dir));
  const save = (path, content) => writeFile(join(target, path), content, { flag: 'wx' });
  for (const file of [
    'src/types.ts', 'src/graph.ts', 'src/ledger.ts', 'src/limits.ts', 'src/model.ts', 'src/http.ts',
    'src/channels/types.ts', 'src/channels/text.ts', 'src/channels/store.ts', 'src/channels/router.ts',
    'src/channels/wecom.ts', 'src/channels/client.ts', 'examples/draft.ts', 'examples/bot.ts',
    'tests/channels.test.ts', 'tests/wecom.test.ts',
    'src/index.ts', 'src/runtime.ts', 'src/storage.ts', 'src/service.ts',
    'pnpm-lock.yaml', 'tsconfig.json', '.env.example', '.gitignore', '.dockerignore', 'Dockerfile',
  ]) await copyFile(join(root, file), join(target, file));
  await copyFile(join(root, 'docs/operations.md'), join(target, 'OPERATIONS.md'));
  await copyFile(join(root, 'docs/wecom.md'), join(target, 'WECOM.md'));
  for (const file of ['wecom.ts', 'agent.ts', 'demo.ts', 'server.ts', 'agent.test.ts']) {
    const content = (await read('starter/' + file)).replaceAll('starter-agent', name);
    await save(file.endsWith('.test.ts') ? 'tests/' + file : 'examples/' + file,
      file.endsWith('.test.ts') ? content.replace("from './agent.js'", "from '../examples/agent.js'") : content);
  }
  const pkg = JSON.parse(await read('package.json'));
  pkg.name = name;
  pkg.description = 'Standalone Agent project';
  delete pkg.scripts.new;
  delete pkg.scripts['verify:starter'];
  delete pkg.scripts['verify:wecom'];
  await save('package.json', JSON.stringify(pkg, null, 2) + '\n');
  await save('README.md', (await read('starter/README.md'))
    .replaceAll('starter-agent', name).replace('../docs/operations.md', 'OPERATIONS.md'));
  console.log('已创建独立项目', target);
  console.log('进入项目后运行 pnpm install --frozen-lockfile && pnpm test && pnpm demo');
}
create(process.argv[2]).catch((error) => {
  console.error(error.code === 'EEXIST' ? '目标已存在，未覆盖。' : error.message);
  process.exitCode = 1;
});
