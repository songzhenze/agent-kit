import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strict as assert } from 'node:assert';
import { createRuntime, sqliteStore } from '../src/index.js';
import { draftExample, extract, offline, operator, reviewer } from './agents.js';

const directory = mkdtempSync(join(tmpdir(), 'agent-kit-demo-'));
const drafts = draftExample(join(directory, 'sample.sqlite'));
function open() {
  const runtime = createRuntime({ project: 'demo', model: offline, storage: sqliteStore(directory) });
  runtime.register(extract);
  runtime.register(drafts.agent);
  return runtime;
}
let kit = open();
try {
  const extracted = await kit.start('extract', { text: '周会；整理资料；确认时间' },
    { actor: operator, requestKey: 'note-1' });
  assert.equal(extracted.status, 'succeeded');
  console.log('1. 离线提取', extracted.result);
  const pending = await kit.start('draft', { text: '下周讨论项目安排' },
    { actor: operator, requestKey: 'sample-1' });
  assert.equal(pending.status, 'waiting', pending.error);
  assert.equal(drafts.count(), 0);
  console.log('2. 等待人工确认，尚未写入', pending.result);
  await kit.close();
  kit = open();
  const restored = await kit.get(pending.id, reviewer);
  // Simulate explicit approval on a disposable local database only.
  const approved = await kit.decide(restored.id, { actor: reviewer, revision: restored.revision, approve: true });
  assert.equal(approved.status, 'succeeded', approved.error);
  await assert.rejects(kit.decide(restored.id, { actor: reviewer, revision: restored.revision, approve: true }),
    { code: 'CONFLICT' });
  assert.equal(drafts.count(), 1);
  console.log('3. 重开数据库后模拟批准，重复批准已拦截。草稿数量', drafts.count());
} finally {
  await kit.close();
  drafts.close();
  rmSync(directory, { recursive: true, force: true });
}
