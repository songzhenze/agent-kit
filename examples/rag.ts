import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { createRuntime, defineAgent, fakeModel, localReranker, sqliteStore } from '../src/index.js';

const employee = { id: 'alice', roles: ['staff'] };
const editor = { id: 'editor', roles: ['editor'] };
const policy = defineAgent({
  id: 'handbook', version: '1',
  system: '从员工手册中逐字摘录能回答问题的一句话。',
  input: z.strictObject({ question: z.string().trim().min(1).max(256) }),
  output: z.strictObject({ answer: z.string().min(1) }),
  authorize: actor => actor.roles.includes('staff'),
  rag: {
    query: input => input.question,
    authorizeRead: (actor, documentId) => actor.roles.includes('staff') &&
      (documentId !== 'management' || actor.roles.includes('manager')),
    authorizeWrite: actor => actor.roles.includes('editor'),
    topK: 2, candidateK: 8, reranker: localReranker, chunkSize: 80, overlap: 12,
  },
  validate: (result, _input, _source, _observations, evidence) =>
    evidence.some(item => item.quote === result.answer),
});

// An offline extractive fixture. It sees only the passages selected by the runtime.
const model = fakeModel(({ input }) => {
  const { knowledge } = z.object({
    knowledge: z.array(z.object({ ref: z.int(), text: z.string() })).min(1),
  }).parse(input);
  const { ref, text } = knowledge[0]!;
  return { result: { answer: text }, citations: [{ ref, quote: text }] };
});

const directory = await mkdtemp(join(tmpdir(), 'kit-rag-'));
function open() {
  const app = createRuntime({ project: 'office', storage: sqliteStore(directory), model });
  app.register(policy);
  return app;
}
try {
  const writer = open();
  try {
    for (const doc of [
      { id: 'travel', title: '差旅制度', text: '差旅报销请在出差结束后 10 个工作日内提交。' },
      { id: 'rooms', title: '会议管理', text: '会议室预订请提前一个工作日办理。' },
      { id: 'management', title: '管理层专用', text: '管理层差旅报销另有审批流程。' },
    ]) await writer.knowledge.upsert(policy.id, doc, { actor: editor });
  } finally { await writer.close(); }

  const app = open();
  try {
    const question = process.argv.slice(2).join(' ') || '差旅报销要在多久内提交？';
    const task = await app.start(policy.id, { question }, { actor: employee, requestKey: 'ask' });
    if (task.error === 'NO_EVIDENCE') console.log('没有找到可引用的资料。生成调用次数', task.metrics?.calls);
    else {
      assert.equal(task.status, 'succeeded', task.error);
      const [evidence] = await app.knowledge.evidence(task.id, employee);
      assert.ok(evidence && evidence.documentId !== 'management');
      assert.deepEqual(task.result, { answer: evidence.quote });
      console.log('问题', question);
      console.log('回答', evidence.quote);
      console.log('出处', evidence.title, '第', evidence.chunk, '段，原文位置', [evidence.start, evidence.end]);
    }
  } finally { await app.close(); }
} finally { await rm(directory, { recursive: true, force: true }); }
