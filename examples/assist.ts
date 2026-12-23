import { createRuntime, type createTextAssistant } from '../src/index.js';

async function readText() {
  let text = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    text += chunk;
    if (text.length > 8000) throw new Error('INVALID_INPUT');
  }
  return text;
}

// Demos always use the local parser, even with a live model configured for the server.
export async function runSample(assistant: ReturnType<typeof createTextAssistant>, stdin: boolean) {
  const { agent, offline, title, sample } = assistant;
  const runtime = createRuntime({ project: agent.id, model: offline });
  try {
    runtime.register(agent);
    const text = stdin ? await readText() : sample;
    const task = await runtime.start(agent.id, { text }, {
      actor: { id: 'local', roles: ['run'] }, requestKey: 'sample',
    });
    if (task.status !== 'succeeded') throw new Error();
    console.log(title + '（本地按标签提取，请核对原文）');
    if (!stdin) console.log(sample);
    for (const field of agent.output.parse(task.result).fields) {
      const values = field.candidates.map(c => JSON.stringify(c.value) + '（第 ' + c.line + ' 行）');
      console.log(field.name, field.status, ...values);
    }
  } catch {
    console.error('材料为空、过长或提取失败，请按原方式核对。');
    process.exitCode = 1;
  } finally { await runtime.close(); }
}
