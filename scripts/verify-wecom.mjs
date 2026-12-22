import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { WSClient } from '@wecom/aibot-node-sdk';
import { connectWecom, createRuntime, openChannelStore, textRoute, wecomSettings } from '../dist/src/index.js';
import { draftExample, extract, offline } from '../dist/examples/agents.js';

// Use the ws implementation installed with the optional SDK for the local peer.
const require = createRequire(import.meta.url);
const { WebSocketServer } = createRequire(require.resolve('@wecom/aibot-node-sdk'))('ws');
const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
await once(server, 'listening');
const config = wecomSettings({
  WECOM_BOT_ID: 'bot', WECOM_BOT_SECRET: 'offline', WECOM_RUN_USERS: 'alice',
  WECOM_REVIEW_USER: 'lead', WECOM_GROUP_IDS: 'room',
});
const silent = () => {};
const client = new WSClient({
  botId: config.botId, secret: config.secret, wsUrl: 'ws://127.0.0.1:' + server.address().port,
  logger: { debug: silent, info: silent, warn: silent, error: silent },
});
const store = await openChannelStore();
const runtime = createRuntime({ project: 'test', model: offline });
const draft = draftExample(':memory:');
runtime.register(draft.agent);
runtime.register(extract);
const done = Promise.withResolvers();
const packets = [];
const timer = setTimeout(() => done.reject(new Error('回环超时')), 10_000);

server.on('connection', socket => {
  const send = frame => socket.send(JSON.stringify(frame));
  function twice(cmd, msgid, body) {
    const frame = { cmd, headers: { req_id: 'req_' + msgid }, body: { aibotid: 'bot', msgid, ...body } };
    send(frame);
    send(frame);
  }
  socket.on('message', frame => {
    const { headers, cmd, body } = JSON.parse(frame);
    send({ headers, errcode: 0, errmsg: 'ok' });
    if (cmd === 'aibot_subscribe') {
      assert.equal(body.bot_id, 'bot');
      twice('aibot_msg_callback', 'one', {
        from: { userid: 'alice' }, chattype: 'group', chatid: 'room',
        msgtype: 'text', text: { content: '/draft 周会内容' },
      });
    } else if (cmd === 'aibot_send_msg') {
      packets.push(body);
      if (body.msgtype === 'template_card') {
        assert.equal(body.chatid, 'lead');
        assert.equal(draft.count(), 0);
        twice('aibot_event_callback', 'two', {
          from: { userid: 'lead' }, chattype: 'single', msgtype: 'event',
          event: { eventtype: 'template_card_event', event_key: 'approve', task_id: body.template_card.task_id },
        });
      }
      if (body.chatid === 'room' && body.markdown.content.includes('已完成')) done.resolve();
    }
  });
});

let service;
try {
  service = await connectWecom({ config, client, runtime, store, project: 'test',
    route: textRoute({ defaultAgent: 'extract', draftAgent: 'draft' }) });
  await done.promise;
  assert.equal(draft.count(), 1);
  assert.equal(packets.length, 5);
  assert.doesNotMatch(JSON.stringify(packets.filter(p => p.chatid === 'room')), /周会内容/);
  assert.match(JSON.stringify(packets.filter(p => p.chatid === 'lead')), /周会内容/);
  console.log('官方 SDK 本机回环通过。重复群消息与重复审批只写入一条草稿，群内未收到待审内容。');
} finally {
  clearTimeout(timer);
  await service?.close();
  await store.close();
  await runtime.close();
  draft.close();
  server.close();
}
