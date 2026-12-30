import { serveAssistant } from '../src/mcp.js';
import profile from './profile.json' with { type: 'json' };

try {
  if (process.argv.length > 3 || (process.argv[2] && process.argv[2] !== '--live')) throw new Error();
  await serveAssistant('starter-agent', profile, process.argv[2] === '--live');
} catch {
  console.error('无法启动只读 MCP 工具，请检查行业配置、启动参数和模型设置。');
  process.exitCode = 1;
}
