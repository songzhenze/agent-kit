import { runSample } from './assist.js';
import { assistant } from './agent.js';

if (process.argv.length > 3 || (process.argv[2] && process.argv[2] !== '--stdin')) {
  console.error('用法为 pnpm demo 或 pnpm demo --stdin');
  process.exitCode = 1;
} else await runSample(assistant, process.argv[2] === '--stdin');
