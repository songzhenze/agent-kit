import { evaluate } from './evaluate.js';
import { assistant } from './agent.js';

try {
  const args = process.argv.slice(2);
  const live = args.at(-1) === '--live';
  if (live) args.pop();
  if (args.length > 1 || args[0]?.startsWith('--')) throw new Error();
  const report = await evaluate(assistant, args[0] ?? 'tests/cases.json', live);
  console.log(live ? '已配置的模型' : '本地按标签匹配', JSON.stringify(report));
  if (report.matched !== report.total) process.exitCode = 1;
} catch {
  console.error('无法回放。请检查样本、模型配置和启动参数。');
  process.exitCode = 1;
}
