import { withDraft } from './draft.js';
import { z } from 'zod';
import { defineAgent, fakeModel, type Actor } from '../src/index.js';

export { draftExample } from './draft.js';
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

// No prompt data, personal data or model credentials are sent outside this process.
export const offline = withDraft(fakeModel(({ input }) => {
  const { text } = z.strictObject({ text: z.string() }).parse(input);
  const [title, ...items] = text.split(/[；;。\n]/).map((s) => s.trim()).filter(Boolean);
  return { title, items: items.length ? items : [title] };
}));
