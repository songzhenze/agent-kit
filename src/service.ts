import { timingSafeEqual } from 'node:crypto';
import { createAgentServer } from './http.js';
import { createChatModel } from './model.js';
import { postgresStore, sqliteStore } from './storage.js';
import { KitError, type Actor, type Model } from './types.js';
import type { createRuntime } from './runtime.js';

export function configuredModel(offline: Model): Model {
  const { MODEL_MODE = 'offline', MODEL_NAME, MODEL_API_KEY, MODEL_BASE_URL, MODEL_METHOD } = process.env;
  if (MODEL_MODE === 'offline') return offline;
  if (MODEL_MODE !== 'live' || !MODEL_NAME || !MODEL_API_KEY || !MODEL_BASE_URL ||
      (MODEL_METHOD && !['jsonSchema', 'functionCalling'].includes(MODEL_METHOD)))
    throw new KitError('INVALID_CONFIG');
  return createChatModel({ model: MODEL_NAME, apiKey: MODEL_API_KEY, baseURL: MODEL_BASE_URL,
    method: MODEL_METHOD === 'functionCalling' ? 'functionCalling' : 'jsonSchema' });
}

export function configuredStore() {
  if (process.env.DATABASE_URL) return postgresStore(process.env.DATABASE_URL);
  if (process.env.NODE_ENV === 'production') throw new KitError('INVALID_CONFIG');
  return sqliteStore(process.env.DATA_DIR || './data');
}

// A local two-identity example. Replace this verifier with the customer's identity
// provider when integrating. Never distribute these tokens in a browser application.
export async function listen(runtime: ReturnType<typeof createRuntime>) {
  const { RUN_TOKEN, REVIEW_TOKEN, HOST = '127.0.0.1', PORT = '4380' } = process.env;
  const valid = (value?: string) => value && /^[A-Za-z0-9_-]{32,128}$/.test(value);
  if (!valid(RUN_TOKEN) || !valid(REVIEW_TOKEN) || RUN_TOKEN === REVIEW_TOKEN ||
      !/^\d{1,5}$/.test(PORT) || Number(PORT) > 65535) throw new KitError('INVALID_CONFIG');
  const tokens = new Map<string, Actor>([
    [RUN_TOKEN!, { id: 'operator', roles: ['run'] }],
    [REVIEW_TOKEN!, { id: 'reviewer', roles: ['review'] }],
  ]);
  const server = createAgentServer(runtime, (value) => {
    for (const [token, actor] of tokens) {
      if (token.length === value.length && timingSafeEqual(Buffer.from(token), Buffer.from(value))) return actor;
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(Number(PORT), HOST, resolve);
  });
  const addr = server.address();
  if (addr && typeof addr !== 'string') console.log('Agent HTTP listening', addr.address, addr.port);
  let closing = false;
  function stop() {
    if (closing) return;
    closing = true;
    server.close(() => { void runtime.close().catch(() => { process.exitCode = 1; }); });
  }
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  return server;
}
