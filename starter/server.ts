import { createRuntime } from '../src/index.js';
import { configuredLimits, configuredModel, configuredStore, listen, logProtection } from '../src/service.js';
import { agent, offline } from './agent.js';

async function main() {
  const runtime = createRuntime({
    limits: configuredLimits('shared'), onProtection: logProtection,
    project: agent.id, model: configuredModel(offline), storage: await configuredStore(),
    onEvent: (event) => console.log(JSON.stringify(event)),
  });
  try {
    runtime.register(agent);
    await listen(runtime);
  } catch (error) {
    await runtime.close();
    throw error;
  }
}

main().catch(() => {
  console.error('启动失败。请检查 .env 中的令牌、模型、数据库与监听端口。');
  process.exitCode = 1;
});
