import { runSample } from '../dist/examples/assist.js';
import { createTextAssistant } from '../dist/src/index.js';
import { loadProfile } from './profiles.mjs';

const args = process.argv.slice(2);
const stdin = args.at(-1) === '--stdin';
if (stdin) args.pop();
try {
  if (args.length === 1) args.unshift('--template');
  if (args.length !== 2) throw new Error();
  const profile = await loadProfile(...args);
  await runSample(createTextAssistant('preview', profile), stdin);
} catch {
  console.error('请执行 pnpm assist freight 或 pnpm assist --profile ./profile.json，可在末尾加 --stdin。');
  process.exitCode = 1;
}
