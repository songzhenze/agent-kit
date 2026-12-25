import { z } from 'zod';
import type { Route } from './types.js';

const context = z.object({ agent: z.string(), text: z.string(), sessionId: z.string().optional() });

// The application defines the agent allowlist. No actor, role, raw action or
// task identifiers are inferred from the incoming message.
export function textRoute(options: { defaultAgent: string; draftAgent?: string }): Route {
  const { defaultAgent, draftAgent } = options;
  const help = '直接发送文本，或用 /more 补充上一条。/reset 清空上下文。' +
    (draftAgent ? '使用 /draft 起草待审内容。' : '');
  return ({ text, session, eventKey }) => {
    const previous = context.safeParse(session).data;
    const value = text.trim();
    if (value === '/reset') return { reply: '已清空当前会话上下文。' };
    const match = /^(\/\S+)(?:\s+([\s\S]*))?$/.exec(value);
    const command = match?.[1];
    let body = match ? (match[2] ?? '').trim() : value;
    let agent = defaultAgent;
    if (command === '/draft' && draftAgent) agent = draftAgent;
    else if (command === '/more' || (!command && previous?.text === '')) {
      if (!previous || ![defaultAgent, draftAgent].includes(previous.agent)) return { reply: '没有可补充的内容。' + help };
      agent = previous.agent;
      if (body && previous.text) body = previous.text + '\n' + body;
      else if (!body && previous.text) return { reply: '请在 /more 后填写补充内容。', session: previous };
    } else if (command) return { reply: help, session: previous };
    // The first event after /reset or a timeout starts a fresh, retry-stable history.
    const sessionId = previous?.sessionId ?? eventKey;
    const next = { agent, text: body, sessionId };
    if (!body) return { reply: '请发送要处理的内容。', session: next };
    return { agent, input: { text: body }, sessionId, session: next };
  };
}
