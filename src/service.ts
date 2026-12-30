import { timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { createAgentServer } from './http.js';
import { limits, type Limits } from './limits.js';
import { postgresLedger, sqliteLedger } from './ledger.js';
import { createChatModel } from './model.js';
import { postgresStore, sqliteStore } from './storage.js';
import { KitError, type Actor, type Model, type ProtectionEvent } from './types.js';
import type { createRuntime } from './runtime.js';

// Only the service entry points read environment variables. Library callers
// supply limits explicitly. Shared tokens must not be treated as one member.
export function configuredLimits(identity: 'member' | 'shared', env = process.env): Limits {
  function numeric(name: string) {
    const value = env[name]?.trim();
    if (!value) return undefined;
    if (!/^\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(Number(value)))
      throw new KitError('INVALID_CONFIG');
    return Number(value);
  }
  const config: Partial<Limits> = {
    perUser: identity === 'shared' ? false : {
      perMinute: numeric('AGENT_USER_PER_MINUTE'), concurrency: numeric('AGENT_USER_CONCURRENCY'),
    },
  };
  const perMinute = numeric('AGENT_PER_MINUTE'), concurrency = numeric('AGENT_CONCURRENCY');
  if (perMinute !== undefined) config.perMinute = perMinute;
  if (concurrency !== undefined) config.concurrency = concurrency;
  if (env.MODEL_MODE === 'live') {
    const maxTotalTokens = numeric('AGENT_MAX_TOTAL_TOKENS');
    if (maxTotalTokens !== undefined) config.maxTotalTokens = maxTotalTokens;
    const maxCost = numeric('AGENT_MAX_COST'), maxDailyCost = numeric('AGENT_DAILY_COST');
    if (maxCost !== undefined || maxDailyCost !== undefined) {
      const inputPerMillion = numeric('AGENT_INPUT_PER_MILLION');
      const outputPerMillion = numeric('AGENT_OUTPUT_PER_MILLION');
      if (inputPerMillion === undefined || outputPerMillion === undefined) throw new KitError('INVALID_CONFIG');
      config.cost = { inputPerMillion, outputPerMillion, maxCost, maxDailyCost,
        ...(maxDailyCost !== undefined && {
          warnPercent: numeric('AGENT_WARN_PERCENT'), timeZone: env.AGENT_BUDGET_TIME_ZONE?.trim() || undefined,
        }),
      };
    }
  }
  return limits(config);
}

export function logProtection(event: ProtectionEvent) {
  console.warn(JSON.stringify({ ...event, source: 'agent-kit' }));
}

// MCP and sample evaluation use transient tasks. Only their daily totals
// need to survive the call, in the same database as HTTP and WeCom.
export async function configuredSpendLedger(limit: Limits) {
  if (!limit.cost?.maxDailyCost) return;
  if (process.env.DATABASE_URL) return postgresLedger(process.env.DATABASE_URL);
  if (process.env.NODE_ENV === 'production') throw new KitError('INVALID_CONFIG');
  return sqliteLedger(join(process.env.DATA_DIR || './data', 'tasks.sqlite'));
}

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
