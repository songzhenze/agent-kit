import { KitError } from '../types.js';
import { createChannelRouter, type ChannelOptions } from './router.js';
import { parseWecom, wecomDelivery, type WecomSender, type wecomSettings } from './wecom.js';

type Config = ReturnType<typeof wecomSettings>;
interface Client extends WecomSender {
  connect(): void;
  disconnect(): void;
  on(name: string, fn: (...args: any[]) => void): unknown;
  off(name: string, fn: (...args: any[]) => void): unknown;
}

async function officialClient({ botId, secret }: Config): Promise<Client> {
  // Keep the baseline build and offline examples usable with --no-optional.
  const sdk = '@wecom/aibot-node-sdk';
  const silent = () => {};
  try {
    const { WSClient } = await import(sdk);
    return new WSClient({ botId, secret, maxReconnectAttempts: -1,
      logger: { debug: silent, info: silent, warn: silent, error: silent } });
  } catch { throw new KitError('INVALID_CONFIG'); }
}

type Options = Pick<ChannelOptions, 'project' | 'runtime' | 'store' | 'route' | 'onFailure'> & {
  config: Config;
  client?: Client;
  onStatus?(status: 'ready' | 'disconnected' | 'error' | 'stopped'): void;
};

export async function connectWecom(options: Options) {
  const { config, onStatus, client = await officialClient(config) } = options;
  const router = createChannelRouter({
    project: options.project, runtime: options.runtime, store: options.store, route: options.route,
    onFailure: options.onFailure, channel: 'wecom', account: config.botId,
    identify: config.identify, reviewer: config.reviewer, allowGroup: config.allowGroup,
    send: wecomDelivery(client, config.webhook), notify: !!config.webhook,
  });
  let ready = false;
  let stopped = false;
  let incoming = Promise.resolve();
  let processing: Promise<void> | undefined;
  const error = () => onStatus?.('error');
  function tick() {
    if (!stopped && ready && !processing)
      processing = router.drain(() => ready && !stopped).catch(error).finally(() => { processing = undefined; });
  }
  function receive(frame: { body?: unknown }) {
    if (!ready || stopped) return;
    const event = parseWecom(frame.body, config.botId, config.name);
    if (!event) return;
    // Preserve wire order even when the identity lookup or PostgreSQL insert is slow.
    incoming = incoming.then(async () => { await router.enqueue(event); tick(); }).catch(error);
  }
  const handlers = {
    'message.text': receive,
    'event.template_card_event': receive,
    authenticated() { ready = true; onStatus?.('ready'); tick(); },
    disconnected() { ready = false; onStatus?.('disconnected'); },
    'event.disconnected_event'() { ready = false; onStatus?.('stopped'); },
    error(reason: { code?: string }) {
      if (reason.code === 'WS_AUTH_FAILURE_EXHAUSTED' || reason.code === 'WS_RECONNECT_EXHAUSTED') onStatus?.('stopped');
      else error();
    },
  };
  for (const [name, fn] of Object.entries(handlers)) client.on(name, fn);
  const timer = setInterval(tick, 1000);
  async function close() {
    stopped = true;
    clearInterval(timer);
    await incoming;
    await processing;
    for (const [name, fn] of Object.entries(handlers)) client.off(name, fn);
    client.disconnect();
  }
  try { client.connect(); }
  catch { await close(); throw new KitError('INVALID_CONFIG'); }
  return { close, retryKey: router.retryKey };
}
