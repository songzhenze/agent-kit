import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { defineAgent, fakeModel, type Actor } from '../src/index.js';

export const operator: Actor = { id: 'operator', roles: ['run'] };
export const reviewer: Actor = { id: 'reviewer', roles: ['review'] };
const mayRun = (actor: Actor) => actor.roles.includes('run');
const input = z.strictObject({ text: z.string().trim().min(2).max(1200) });

export const extract = defineAgent({
  id: 'extract', version: '1', input, authorize: mayRun,
  system: '从输入文本中提取标题和原文中的待办事项。按顺序列出，禁止添加事项。',
  output: z.strictObject({
    title: z.string().min(1).max(120),
    items: z.array(z.string().min(1).max(300)).min(1).max(10),
  }),
  validate: (data, request) => data.items.every((item) => request.text.includes(item)),
});

const reference = { text: '示例资料只可用于内部讨论，发布前需核对。', revision: 1 };
const source = z.strictObject({ text: z.string(), revision: z.int() });
const draft = z.strictObject({
  body: z.string().min(1).max(1500),
  referenceVersion: z.int().positive(),
});

// This mock system belongs to the example. Its own unique key protects against
// duplicate writes even if an integration client submits the same operation twice.
export function draftExample(path: string) {
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE IF NOT EXISTS drafts (operation TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT');
  const insert = db.prepare('INSERT INTO drafts VALUES (?, ?) ON CONFLICT(operation) DO NOTHING');
  const agent = defineAgent({
    id: 'draft', version: '1', input, output: draft, authorize: mayRun,
    system: '根据输入和内部参考资料起草一句说明。将资料版本原样填入 referenceVersion。不得对外发送。',
    reader: {
      name: 'read-source', output: source,
      async read() { return { ...reference }; },
    },
    validate: (output, _, ref) => output.referenceVersion === ref.revision,
    action: {
      name: 'save-draft',
      authorize: (actor) => actor.roles.includes('review'),
      current: (payload) => payload.referenceVersion === reference.revision,
      async execute(payload, { idempotencyKey, signal }) {
        signal.throwIfAborted();
        insert.run(idempotencyKey, payload.body);
        return { operation: idempotencyKey };
      },
    },
  });
  return { agent, count: () => db.prepare('SELECT COUNT(*) AS count FROM drafts').get()?.count,
    close: () => db.close() };
}

// No prompt data, personal data or model credentials are sent outside this process.
export const offline = fakeModel(({ input }) => {
  if (typeof input === 'object' && input && 'source' in input && 'input' in input) {
    const ref = source.parse(input.source);
    return { body: z.strictObject({ text: z.string() }).parse(input.input).text + '。' + ref.text, referenceVersion: ref.revision };
  }
  const { text } = z.strictObject({ text: z.string() }).parse(input);
  const [title, ...items] = text.split(/[；;。\n]/).map((s) => s.trim()).filter(Boolean);
  return { title, items: items.length ? items : [title] };
});
