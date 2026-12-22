import { createHash } from 'node:crypto';
import { z } from 'zod';
import { KitError, type Actor } from '../types.js';
import type { ChannelEvent, Delivery } from './types.js';

const id = z.string().min(1).max(256).regex(/^[^\s\x00-\x1f]+$/);
const frame = z.object({
  msgid: id, aibotid: id, chatid: id.optional(), chattype: z.enum(['single', 'group']).optional(),
  from: z.object({ userid: id, corpid: z.never().optional() }),
  msgtype: z.enum(['text', 'event']),
  text: z.object({ content: z.string().trim().min(1).max(4096) }).optional(),
  event: z.object({ eventtype: z.literal('template_card_event'), task_id: z.string().regex(/^[a-f0-9]{32}$/),
    event_key: z.enum(['approve', 'reject']) }).optional(),
});

// Only call with frames from the authenticated internal bot connection.
export function parseWecom(input: unknown, botId: string, name?: string): ChannelEvent | undefined {
  const body = frame.safeParse(input).data;
  if (!body || body.aibotid !== botId || (body.chattype === 'group') !== !!body.chatid) return;
  const address = { id: body.msgid, user: body.from.userid };
  if (body.msgtype === 'text' && body.text && body.chattype) {
    let text = body.text.content;
    if (body.chatid && name && text.startsWith('@' + name)) {
      const tail = text.slice(name.length + 1);
      if (/^\s/.test(tail)) text = tail.trimStart();
    }
    return { ...address, ...(body.chatid && { group: body.chatid }), kind: 'text', text };
  }
  if (body.msgtype === 'event' && body.event && !body.chatid)
    return { ...address, kind: 'decision', card: body.event.task_id, approve: body.event.event_key === 'approve' };
}

const validKey = /^[a-zA-Z0-9_-]{1,128}$/;
export function wecomSettings(env: NodeJS.ProcessEnv) {
  const { WECOM_BOT_ID: botId, WECOM_BOT_SECRET: secret, WECOM_RUN_USERS,
    WECOM_REVIEW_USER: reviewer, WECOM_GROUP_IDS, WECOM_WEBHOOK_KEY: webhook } = env;
  const list = (value?: string) => new Set((value ?? '').split(',').map(v => v.trim()).filter(Boolean));
  const users = list(WECOM_RUN_USERS);
  const groups = list(WECOM_GROUP_IDS);
  if (!botId || !secret?.trim() || !users.size || (reviewer && users.has(reviewer)) ||
      (webhook && !validKey.test(webhook)) ||
      [botId, ...users, ...groups, ...(reviewer ? [reviewer] : [])].some(v => !id.safeParse(v).success))
    throw new KitError('INVALID_CONFIG');
  return {
    botId, secret, reviewer, webhook, name: env.WECOM_BOT_NAME?.trim(),
    allowGroup: (group: string) => groups.has(group),
    identify(user: string): Actor | undefined {
      const role = reviewer && user === reviewer ? 'review' : users.has(user) ? 'run' : undefined;
      if (!role) return;
      const identity = createHash('sha256').update(JSON.stringify([botId, user])).digest('hex');
      return { id: 'wecom:' + identity, roles: [role] };
    },
  };
}

export async function sendWecomWebhook(key: string, text: string) {
  if (!validKey.test(key)) throw new KitError('INVALID_CONFIG');
  if (!text.trim() || Buffer.byteLength(text) > 2048) throw new KitError('INVALID_INPUT');
  try {
    const response = await fetch('https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=' + key, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgtype: 'text', text: { content: text } }),
    });
    if (!response.ok || (await response.json()).errcode !== 0) throw new Error();
  } catch { throw new KitError('TOOL_ERROR'); }
}

type Body = { msgtype: 'markdown'; markdown: { content: string } } |
  { msgtype: 'template_card'; template_card: { card_type: string; task_id: string;
    main_title: { title: string; desc: string }; button_list: { text: string; key: string; style: number }[] } };
export interface WecomSender {
  sendMessage(chat: string, body: Body): Promise<{ errcode?: number }>;
}

export function wecomDelivery(client: WecomSender, webhook?: string) {
  async function send(chat: string, body: Body) {
    if ((await client.sendMessage(chat, body)).errcode !== 0) throw new KitError('TOOL_ERROR');
  }
  const markdown = (chat: string, content: string) => send(chat, { msgtype: 'markdown', markdown: { content } });
  const block = (text: string) => '```\n' + text.replaceAll('`', '\\u0060').replaceAll('<', '\\u003c') + '\n```';
  return async (output: Delivery) => {
    if (output.kind === 'notice') {
      if (webhook) await sendWecomWebhook(webhook, 'Agent 任务状态 ' + output.status);
      return;
    }
    if (output.kind === 'text') {
      const content = block(output.text);
      return markdown(output.group ?? output.user, Buffer.byteLength(content) > 4096
        ? '结果过长，请联系管理员在任务系统中查看。' : content);
    }
    const desc = output.task + ' · 版本 ' + output.revision;
    const content = '待审任务 ' + desc + '\n' + block(output.snapshot);
    if (Buffer.byteLength(content) > 4096)
      return markdown(output.user, '任务 ' + desc + ' 内容过长，请在任务系统核对全文并审批。');
    await markdown(output.user, content);
    await send(output.user, { msgtype: 'template_card', template_card: {
      card_type: 'button_interaction', task_id: output.card,
      main_title: { title: '确认执行任务', desc },
      button_list: [{ text: '批准', key: 'approve', style: 1 }, { text: '拒绝', key: 'reject', style: 2 }],
    } });
  };
}
