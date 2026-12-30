import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  connectWecom, createChannelRouter, createRuntime, openChannelStore, parseWecom, textRoute,
  wecomSettings, type ChannelOptions, type Definition, type Model,
} from '../src/index.js';
import { configuredLimits, configuredModel, configuredStore, logProtection } from '../src/service.js';
import { draftExample } from './draft.js';

async function demo(options: Pick<ChannelOptions, 'store' | 'runtime' | 'project' | 'route'>, sample?: string) {
  const config = wecomSettings({ WECOM_BOT_ID: 'demo', WECOM_BOT_SECRET: 'offline',
    WECOM_RUN_USERS: 'alice', WECOM_REVIEW_USER: 'lead' });
  let card: string | undefined;
  const replies: string[] = [];
  const router = createChannelRouter({
    ...options, channel: 'wecom', account: config.botId, identify: config.identify, reviewer: config.reviewer,
    async send(output) {
      if (output.kind === 'review') {
        card = output.card;
        console.log('审核人私聊', output.snapshot, '[批准] [拒绝]');
      } else if (output.kind === 'text') {
        replies.push(output.text);
        console.log(output.user, output.text);
      }
    },
  });
  const message = { aibotid: 'demo', chattype: 'single', from: { userid: 'alice' }, msgtype: 'text' };
  const contents = sample === undefined ? ['周会；整理资料', '/draft', '周五前完成核对'] : [sample, '/draft'];
  for (const [msgid, content] of contents.entries()) {
    const event = parseWecom({ ...message, msgid: String(msgid), text: { content } }, 'demo');
    assert.ok(event && await router.enqueue(event));
  }
  await router.drain();
  if (sample !== undefined) {
    assert.equal(card, undefined);
    assert.equal(replies.length, 2);
    assert.ok(JSON.parse(replies[0]!).fields.every((f: { status: string }) => f.status === '待核对'));
    assert.doesNotMatch(replies[1]!, /draft/);
    return;
  }
  assert.ok(card);
  const click = parseWecom({ ...message, msgid: 'click', from: { userid: 'lead' }, msgtype: 'event',
    event: { eventtype: 'template_card_event', task_id: card, event_key: 'approve' } }, 'demo');
  assert.ok(click && await router.enqueue(click));
  assert.equal(await router.enqueue(click), false);
  await router.drain();
}

export async function runBot<I, O>(project: string, agent: Definition<I, O>, offline: Model,
  readOnly?: { sample: string }) {
  const simulate = process.argv[2] === '--demo';
  try {
    await using cleanup = new AsyncDisposableStack();
    const config = simulate ? undefined : wecomSettings(process.env);
    if (readOnly && config && (config.reviewer || config.webhook || process.env.WECOM_GROUP_IDS?.trim()))
      throw new Error('只读行业示例仅支持私聊');
    const directory = process.env.DATA_DIR || './data';
    const model = simulate ? offline : configuredModel(offline);
    const storage = simulate ? undefined : await configuredStore();
    if (storage) cleanup.defer(storage.close);
    const runtime = createRuntime({ project, model, storage,
      limits: simulate ? undefined : configuredLimits('member'), onProtection: logProtection });
    if (!storage) cleanup.defer(runtime.close);
    const store = await openChannelStore(simulate ? {} : { directory, databaseUrl: process.env.DATABASE_URL });
    cleanup.defer(store.close);
    runtime.register(agent);
    const review = !readOnly && (simulate || !!config?.reviewer);
    if (!simulate && review) mkdirSync(directory, { recursive: true, mode: 0o700 });
    const drafts = review ? draftExample(simulate ? ':memory:' : join(directory, 'example-drafts.sqlite')) : undefined;
    if (drafts) {
      cleanup.defer(drafts.close);
      // A generated project may itself be named "draft".
      if (agent.id === drafts.agent.id) drafts.agent.id = 'example.draft';
      runtime.register(drafts.agent);
    }
    const route = textRoute({ defaultAgent: agent.id, draftAgent: drafts?.agent.id });
    const options = { project, runtime, store, route };
    if (!config) {
      await demo(options, readOnly?.sample);
      if (readOnly) console.log('只读私聊离线验收通过。');
      else {
        assert.equal(drafts?.count(), 1);
        console.log('离线验收通过，重复点击只写入一条草稿。');
      }
      return;
    }
    const stopped = Promise.withResolvers<void>();
    const service = await connectWecom({ ...options, config,
      onStatus(status) {
        console.log('WeCom', status);
        if (status === 'stopped') { process.exitCode = 1; stopped.resolve(); }
      },
      onFailure: failure => console.error('WeCom delivery', failure),
    });
    cleanup.defer(service.close);
    const stop = () => stopped.resolve();
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    cleanup.defer(() => { process.off('SIGTERM', stop); process.off('SIGINT', stop); });
    if (process.argv[2] === '--retry') {
      const key = process.argv[3];
      if (!key || !await service.retryKey(key)) throw new Error();
      console.log('已将失败的事件重新入队。');
    }
    await stopped.promise;
  } catch {
    console.error('企微服务启动或运行失败，请检查配置、可选 SDK、数据库和重试编号。');
    process.exitCode = 1;
  }
}
