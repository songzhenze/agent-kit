import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import * as kit from '../src/index.js';

const base = { msgid: 'msg1', aibotid: 'bot', chattype: 'single', from: { userid: 'alice' } };
const text = { ...base, msgtype: 'text', text: { content: '周会' }, response_url: 'do-not-persist', roles: ['review'] };
const card = 'c'.repeat(32);
const event = { ...base, msgtype: 'event', create_time: 1800000000,
  event: { eventtype: 'template_card_event', event_key: 'approve', task_id: card } };

test('企微只提取当前机器人的文本和私聊卡片，丢弃临时 URL、伪造角色及不完整群信息', () => {
  assert.deepEqual(kit.parseWecom(text, 'bot'), { id: 'msg1', kind: 'text', text: '周会', user: 'alice' });
  assert.deepEqual(kit.parseWecom({ ...text, chattype: 'group', chatid: 'group1' }, 'bot'),
    { id: 'msg1', kind: 'text', text: '周会', user: 'alice', group: 'group1' });
  assert.deepEqual(kit.parseWecom(event, 'bot'), { id: 'msg1', user: 'alice', kind: 'decision', approve: true, card });
  assert.deepEqual(kit.parseWecom({ ...event, chattype: undefined, event: { ...event.event, event_key: 'reject' } }, 'bot'),
    { id: 'msg1', user: 'alice', kind: 'decision', approve: false, card });
  for (const body of [null, {}, { ...text, aibotid: 'other' }, { ...text, msgtype: 'file' },
    { ...text, chattype: 'group' }, { ...text, from: { userid: 'alice', corpid: 'external' } },
    { ...event, chattype: 'group', chatid: 'group1' }, { ...event, chatid: 'room' },
    { ...event, event: { ...event.event, event_key: 'anything' } }])
    assert.equal(kit.parseWecom(body, 'bot'), undefined);
});

test('审核人收到完整快照及同编号审批按钮，内容超长时不发送可点击的截断快照', async () => {
  const sent: unknown[] = [];
  const send = kit.wecomDelivery({ async sendMessage(chat, body) {
    sent.push([chat, body]); return { errcode: 0 };
  } });
  const review = { kind: 'review', user: 'lead', card, snapshot: '{"value":"待审"}', task: 'id1', revision: 7 } as const;
  await send(review);
  assert.equal(sent.length, 2);
  assert.match(JSON.stringify(sent[0]), /待审/);
  assert.match(JSON.stringify(sent[0]), /id1/);
  assert.deepEqual(sent[1], ['lead', { msgtype: 'template_card', template_card: {
    card_type: 'button_interaction', task_id: card,
    main_title: { title: '确认执行任务', desc: 'id1 · 版本 7' },
    button_list: [{ text: '批准', key: 'approve', style: 1 }, { text: '拒绝', key: 'reject', style: 2 }],
  } }]);
  await send({ ...review, snapshot: '长'.repeat(5000) });
  assert.doesNotMatch(JSON.stringify(sent.slice(2)), /button_interaction/);
  assert.match(JSON.stringify(sent.slice(2)), /id1/);
});

test('群通知仅用固定企微地址，检查平台回执，不跟随跳转、不泄露密钥', async t => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const response = t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return Response.json({ errcode: calls.length === 1 ? 0 : 40001, errmsg: 'sensitive' });
  });
  await kit.sendWecomWebhook('test-key', '任务已完成');
  assert.equal(calls[0]?.url, 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test-key');
  assert.equal(calls[0]?.init?.redirect, 'error');
  assert.equal(calls[0]?.init?.method, 'POST');
  assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), { msgtype: 'text', text: { content: '任务已完成' } });
  await assert.rejects(kit.sendWecomWebhook('test-key', '任务已完成'), { message: 'TOOL_ERROR' });
  response.mock.mockImplementation(async () => { throw new Error('sensitive'); });
  await assert.rejects(kit.sendWecomWebhook('test-key', '失败'), { message: 'TOOL_ERROR' });
  await assert.rejects(kit.sendWecomWebhook('bad&key=evil', '任务'), { message: 'INVALID_CONFIG' });
});

test('未指定用户、审核人兼任发起人或伪造群权限时拒绝，配置按成员隔离', () => {
  const env = { WECOM_BOT_ID: 'bot', WECOM_BOT_SECRET: 'secret', WECOM_RUN_USERS: 'alice, bob',
    WECOM_REVIEW_USER: 'lead', WECOM_GROUP_IDS: 'room' };
  for (const broken of [{}, { ...env, WECOM_REVIEW_USER: 'bob' }, { ...env, WECOM_RUN_USERS: '' }])
    assert.throws(() => kit.wecomSettings(broken), { code: 'INVALID_CONFIG' });
  const config = kit.wecomSettings(env);
  assert.deepEqual(config.identify('lead')?.roles, ['review']);
  assert.deepEqual(config.identify('alice')?.roles, ['run']);
  assert.notEqual(config.identify('alice')?.id, config.identify('bob')?.id);
  assert.equal(config.identify('unknown'), undefined);
  assert.equal(config.allowGroup('room'), true);
  assert.equal(config.allowGroup('unknown'), false);
  assert.equal(kit.wecomSettings({ ...env, WECOM_GROUP_IDS: '' }).allowGroup('room'), false);
});

test('连接认证前不消费，认证后处理真实帧结构，重复帧只回复一次，关闭后停止接收', { timeout: 5000 }, async () => {
  const { EventEmitter } = await import('node:events');
  const schema = z.object({ text: z.string() });
  const extract = kit.defineAgent({ id: 'extract', version: '1', input: schema, output: schema,
    system: 'echo', authorize: a => a.roles.includes('run') });
  const offline = kit.fakeModel(({ input }) => input);
  const runtime = kit.createRuntime({ project: 'example', model: offline });
  runtime.register(extract);
  const store = await kit.openChannelStore();
  const socket = new EventEmitter();
  const delivered = Promise.withResolvers<unknown>();
  const outputs: unknown[] = [];
  const client = Object.assign(socket, {
    connect() {}, disconnect() { socket.emit('disconnected'); },
    async sendMessage(chat: string, body: unknown) {
      outputs.push([chat, body]);
      delivered.resolve(outputs[0]);
      return { errcode: 0 };
    },
  });
  const config = kit.wecomSettings({ WECOM_BOT_ID: 'bot', WECOM_BOT_SECRET: 'secret', WECOM_RUN_USERS: 'alice' });
  const service = await kit.connectWecom({ project: 'example', runtime, store, config, client,
    route: kit.textRoute({ defaultAgent: 'extract' }) });
  try {
    socket.emit('message.text', { body: text });
    assert.equal(outputs.length, 0);
    socket.emit('authenticated');
    socket.emit('message.text', { body: text });
    socket.emit('message.text', { body: text });
    const result = await delivered.promise;
    assert.match(JSON.stringify(result), /周会/);
    assert.match(JSON.stringify(result), /alice/);
  } finally { await service.close(); await store.close(); await runtime.close(); }
  assert.equal(outputs.length, 1);
  assert.equal(socket.listenerCount('message.text'), 0);
});

test('连接认证重试耗尽后要求宿主停止，不泄露 SDK 异常内容', async () => {
  const { EventEmitter } = await import('node:events');
  const store = await kit.openChannelStore();
  const runtime = kit.createRuntime({ project: 'bot', model: kit.fakeModel(() => ({})) });
  const client = Object.assign(new EventEmitter(), {
    connect() {}, disconnect() {}, async sendMessage() { return { errcode: 0 }; },
  });
  const statuses: string[] = [];
  const service = await kit.connectWecom({ runtime, store, project: 'bot', client,
    config: kit.wecomSettings({ WECOM_BOT_ID: 'x', WECOM_BOT_SECRET: 'secret', WECOM_RUN_USERS: 'me' }),
    route: kit.textRoute({ defaultAgent: 'extract' }), onStatus: status => statuses.push(status) });
  try {
    client.emit('error', { code: 'WS_AUTH_FAILURE_EXHAUSTED', message: 'sensitive' });
    assert.deepEqual(statuses, ['stopped']);
  } finally { await service.close(); await store.close(); await runtime.close(); }
});

test('群内保留 @机器人 前缀的回调也能识别命令，普通单聊保留原文', () => {
  const prefixed = { ...text, text: { content: '@报价助手　/draft 周会' } };
  const group = { ...prefixed, chattype: 'group', chatid: 'room' };
  assert.equal(kit.parseWecom(group, 'bot', '报价助手')?.kind, 'text');
  assert.deepEqual(kit.parseWecom(group, 'bot', '报价助手'),
    { id: 'msg1', kind: 'text', text: '/draft 周会', user: 'alice', group: 'room' });
  assert.deepEqual(kit.parseWecom(prefixed, 'bot', '报价助手'),
    { id: 'msg1', kind: 'text', text: '@报价助手　/draft 周会', user: 'alice' });
});
