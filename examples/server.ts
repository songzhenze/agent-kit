import { createRuntime } from '../src/index.js';
import { configuredLimits, configuredModel, configuredStore, listen, logProtection } from '../src/service.js';
import { draftExample, extract, offline } from './agents.js';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';

async function start() {
  const kit = createRuntime({
    limits: configuredLimits('shared'), onProtection: logProtection,
    project: 'examples', model: configuredModel(offline), storage: await configuredStore(),
    onEvent: (event) => console.log(JSON.stringify(event)),
  });
  const directory = process.env.DATA_DIR || './data';
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const drafts = draftExample(join(directory, 'example-drafts.sqlite'));
  kit.register(extract);
  kit.register(drafts.agent);
  try {
    const server = await listen(kit);
    server.once('close', () => drafts.close());
  } catch (error) {
    drafts.close();
    await kit.close();
    throw error;
  }
}

start().catch(() => {
  console.error('启动失败。请检查独立的 RUN_TOKEN、REVIEW_TOKEN、模型、存储配置和监听端口。');
  process.exitCode = 1;
});
