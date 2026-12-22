import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { defineAgent, fakeModel, type Actor, type Model, type ModelRequest } from '../src/index.js';

const mayRun = (actor: Actor) => actor.roles.includes('run');
const input = z.strictObject({ text: z.string().trim().min(2).max(1200) });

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

export function withDraft(fallback: Model) {
  const fixture = fakeModel((request) => {
    const { input: value, source: ref } = z.object({ input, source }).parse(request.input);
    return { body: value.text + '。' + ref.text, referenceVersion: ref.revision };
  });
  return { name: fallback.name, generate(request: ModelRequest) {
    return request.schema === draft ? fixture.generate(request) : fallback.generate(request);
  } };
}
