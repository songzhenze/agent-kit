import { serveAssistant } from '../dist/src/mcp.js';
import { loadProfile } from './profiles.mjs';

const args = process.argv.slice(2);
const live = args.at(-1) === '--live';
if (live) args.pop();
try {
  if (args.length === 1) args.unshift('--template');
  if (args.length !== 2) throw new Error();
  await serveAssistant('preview', await loadProfile(...args), live);
} catch {
  console.error('请先构建并运行 node scripts/mcp.mjs freight 或 node scripts/mcp.mjs --profile ./profile.json。');
  process.exitCode = 1;
}
