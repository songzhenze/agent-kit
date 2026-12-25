import { z } from 'zod';
import {
  KitError, type Actor, type AgentMemory, type Definition, type MemoryContext, type MemoryScope,
} from './types.js';

type Spec = Definition<unknown, unknown, unknown>;
type Query = (sql: string, values: (string | number)[]) => Promise<Record<string, unknown>[]>;
type Address = { project: string; scope: string };
type Entry = { key: string; value: string };
type Target = { key: string } | { sessionId: string } | { all: true };

// The empty session holds explicitly supplied preferences. Each nonempty session
// holds application summaries keyed by task ID, visible only on confirmed success.
export const memorySchema = (postgres: boolean) => `
  CREATE TABLE IF NOT EXISTS agent_kit_memory (
    seq ${postgres ? 'BIGSERIAL' : 'INTEGER'} PRIMARY KEY,
    project TEXT NOT NULL, scope TEXT NOT NULL, session_id TEXT NOT NULL,
    name TEXT NOT NULL, content TEXT NOT NULL, saved BIGINT NOT NULL, expires BIGINT NOT NULL,
    UNIQUE (project, scope, session_id, name)
  );
  CREATE INDEX IF NOT EXISTS agent_kit_memory_recent
    ON agent_kit_memory (project, scope, session_id, saved DESC, seq DESC);
  CREATE INDEX IF NOT EXISTS agent_kit_memory_expiry ON agent_kit_memory (project, expires);
`;

export function memoryRepository(query: Query) {
  async function run(sql: string, ...args: (string | number)[]) {
    try { return await query(sql, args); }
    catch { throw new KitError('INTERNAL_ERROR'); }
  }

  return {
    async save({ project, scope }: Address, session: string, { key, value }: Entry, now: number, ttl: number) {
      await run(`INSERT INTO agent_kit_memory(project,scope,session_id,name,content,saved,expires)
        VALUES ($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT(project,scope,session_id,name) DO UPDATE SET
        content=excluded.content, saved=excluded.saved, expires=excluded.expires`,
      project, scope, session, key, value, now, now + ttl);
    },
    async load({ project, scope }: Address, session: string | undefined, now: number, turns: number): Promise<MemoryContext> {
      const facts = await run(`SELECT name,content FROM agent_kit_memory
        WHERE project=$1 AND scope=$2 AND session_id='' AND expires>$3 ORDER BY saved DESC, seq DESC LIMIT 32`,
      project, scope, now);
      const history = !session ? [] : await run(`SELECT m.content FROM agent_kit_memory m
        JOIN agent_kit_tasks t ON t.project=m.project AND t.id=m.name
        WHERE m.project=$1 AND m.scope=$2 AND m.session_id=$3 AND m.expires>$4 AND t.status='succeeded'
        ORDER BY m.saved DESC, m.seq DESC LIMIT $5`, project, scope, session, now, turns);
      return {
        facts: facts.map(row => ({ key: String(row.name), value: String(row.content) })),
        history: history.reverse().map(row => String(row.content)),
      };
    },
    async forget({ project, scope }: Address, target: Target) {
      const sql = 'DELETE FROM agent_kit_memory WHERE project=$1 AND scope=$2';
      if ('key' in target) await run(sql + " AND session_id='' AND name=$3", project, scope, target.key);
      else if ('sessionId' in target) await run(sql + ' AND session_id=$3', project, scope, target.sessionId);
      else await run(sql, project, scope);
    },
    async prune(project: string, now: number) {
      await run('DELETE FROM agent_kit_memory WHERE project=$1 AND expires<=$2', project, now);
    },
  };
}

export type MemoryRepository = ReturnType<typeof memoryRepository>;

const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/);
const ttl = z.int().positive().max(365 * 86_400_000);
const settings = z.strictObject({
  keys: z.array(identifier).max(32).default([]),
  ttlMs: ttl.default(30 * 86_400_000),
  sessionTtlMs: ttl.default(1_800_000),
  maxTurns: z.int().min(1).max(50).default(6),
  maxBytes: z.int().min(32).max(65_536).default(4096),
  summarize: z.custom<NonNullable<AgentMemory<unknown, unknown>['summarize']>>(fn => typeof fn === 'function').optional(),
});

export function checkMemory(config: AgentMemory<unknown, unknown>, store?: MemoryRepository) {
  const value = settings.safeParse(config).data;
  if (!store || !value || (!value.keys.length && !value.summarize) || new Set(value.keys).size !== value.keys.length)
    throw new KitError('INVALID_CONFIG');
  Object.freeze(value.keys);
  return Object.freeze(value);
}

function validText(value: string) {
  return typeof value === 'string' && !!value.trim() && !value.includes('\0') &&
    value.isWellFormed() && Buffer.byteLength(value) <= 2048;
}

export function agentMemory(project: string, store: MemoryRepository | undefined, now: () => number,
  resolve: (name: string, actor: Actor) => { spec: Spec; actor: Actor }) {
  function open(spec: Spec, { actor, memoryScope }: MemoryScope, sessionId?: string) {
    if (!spec.memory || !store) throw new KitError('INVALID_CONFIG');
    if ((memoryScope !== undefined && !identifier.safeParse(memoryScope).success) ||
        (sessionId !== undefined && !identifier.safeParse(sessionId).success)) throw new KitError('INVALID_INPUT');
    const address = { project, scope: JSON.stringify([spec.id, spec.version, actor.id, memoryScope ?? '']) };
    const { summarize, keys, maxTurns, ttlMs, sessionTtlMs } = spec.memory;
    const repository = store;
    return {
      async recall() {
        const context = await repository.load(address, summarize && sessionId, now(), maxTurns!);
        context.facts = context.facts.filter(entry => keys!.includes(entry.key));
        return context;
      },
      async remember({ key, value }: Entry) {
        if (!keys!.includes(key) || !validText(value)) throw new KitError('INVALID_INPUT');
        await repository.save(address, '', { key, value }, now(), ttlMs!);
      },
      async summarize(taskId: string, input: unknown, output: unknown) {
        if (!summarize || !sessionId) return;
        const value = summarize(structuredClone(input), structuredClone(output));
        if (value === undefined) return;
        if (!validText(value)) throw new KitError('INVALID_OUTPUT');
        await repository.save(address, sessionId, { key: taskId, value }, now(), sessionTtlMs!);
      },
      async forget(target: Target) {
        if ('key' in target) {
          if (!keys!.includes(target.key)) throw new KitError('INVALID_INPUT');
        } else if ('sessionId' in target) {
          if (!identifier.safeParse(target.sessionId).success) throw new KitError('INVALID_INPUT');
        } else if (target.all !== true) throw new KitError('INVALID_INPUT');
        await repository.forget(address, target);
      },
    };
  }

  function access(name: string, opts: MemoryScope, sessionId?: string) {
    const { spec, actor } = resolve(name, opts.actor);
    return open(spec, { actor, memoryScope: opts.memoryScope }, sessionId);
  }
  return {
    open,
    async remember(name: string, opts: MemoryScope & Entry) {
      return access(name, opts).remember(opts);
    },
    async recall(name: string, opts: MemoryScope & { sessionId?: string }) {
      return access(name, opts, opts.sessionId).recall();
    },
    async forget(name: string, opts: MemoryScope & Target) {
      return access(name, opts).forget(opts);
    },
    async pruneMemory() {
      if (!store) throw new KitError('INVALID_CONFIG');
      await store.prune(project, now());
    },
  };
}
