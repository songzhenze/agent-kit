import { z } from 'zod';
import { defineAgent, fakeModel } from '../src/index.js';

const input = z.strictObject({ text: z.string().trim().min(1).max(1000) });
export const agent = defineAgent({
  id: 'starter-agent',
  version: '1',
  system: '提取一条不超过 120 字的摘要。仅使用输入中明确给出的信息。',
  input,
  output: z.strictObject({ summary: z.string().min(1).max(120) }),
  authorize: (actor) => actor.roles.includes('run'),
});

// A deterministic fixture for tests. Live calls are opt-in on the HTTP service.
export const offline = fakeModel((request) => ({
  summary: input.parse(request.input).text.slice(0, 120),
}));
