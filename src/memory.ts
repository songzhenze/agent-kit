import { embed, terms } from './retrieval.js';
import type { metering } from './limits.js';
import type { DailyBudget } from './spend.js';
import { z } from 'zod';
import {
  KitError, type Actor, type AgentMemory, type Definition, type DocumentVersion,
  type MemoryContext, type MemoryScope, type Task,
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
    async load({ project, scope }: Address, session: string | undefined, now: number, turns: number,
      visible?: (task: Task) => boolean): Promise<MemoryContext> {
      const facts = await run(`SELECT name,content FROM agent_kit_memory
        WHERE project=$1 AND scope=$2 AND session_id='' AND expires>$3 ORDER BY saved DESC, seq DESC LIMIT 32`,
      project, scope, now);
      const history = !session ? [] : await run(`SELECT m.content${visible ? ', t.document' : ''} FROM agent_kit_memory m
        JOIN agent_kit_tasks t ON t.project=m.project AND t.id=m.name
        WHERE m.project=$1 AND m.scope=$2 AND m.session_id=$3 AND m.expires>$4 AND t.status='succeeded'
        ORDER BY m.saved DESC, m.seq DESC LIMIT $5`, project, scope, session, now, turns);
      return {
        facts: facts.map(row => ({ key: String(row.name), value: String(row.content) })),
        history: history.reverse().filter(row => !visible || visible(JSON.parse(String(row.document))))
          .map(row => String(row.content)),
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
  autoSummary: z.strictObject({
    select: z.custom<(input: unknown, output: unknown) => string | undefined>(fn => typeof fn === 'function'),
    maxBytes: z.int().min(32).max(2048).default(512),
  }).optional(),
  retrieval: z.strictObject({
    query: z.custom<(input: unknown) => string>(fn => typeof fn === 'function'),
    dedupeSimilarity: z.number().min(0.5).max(1).optional(),
    candidates: z.int().min(1).max(100).default(50),
    topK: z.int().min(1).max(50).default(6),
    embeddings: z.custom<import('./types.js').EmbeddingModel>(v =>
      !!v && typeof v === 'object' && 'id' in v && typeof v.id === 'string' && !!v.id.trim() &&
      'embed' in v && typeof v.embed === 'function').optional(),
  }).optional(),
  summarize: z.custom<NonNullable<AgentMemory<unknown, unknown>['summarize']>>(fn => typeof fn === 'function').optional(),
});

export function checkMemory(config: AgentMemory<unknown, unknown>, store?: MemoryRepository) {
  const value = settings.safeParse(config).data;
  if (!store || !value || (!value.keys.length && !value.summarize && !value.autoSummary) ||
      (value.retrieval?.dedupeSimilarity !== undefined && !value.retrieval.embeddings) ||
      (value.summarize && value.autoSummary) || new Set(value.keys).size !== value.keys.length)
    throw new KitError('INVALID_CONFIG');
  Object.freeze(value.keys);
  if (value.autoSummary) Object.freeze(value.autoSummary);
  if (value.retrieval) Object.freeze(value.retrieval);
  return Object.freeze(value);
}

function validText(value: string) {
  return typeof value === 'string' && !!value.trim() && !value.includes('\0') &&
    value.isWellFormed() && Buffer.byteLength(value) <= 2048;
}

export function agentMemory(project: string, store: MemoryRepository | undefined, now: () => number,
  resolve: (name: string, actor: Actor) => { spec: Spec; actor: Actor },
  versions: (spec: Spec) => Promise<Map<string, string>>) {
  function open(spec: Spec, { actor, memoryScope }: MemoryScope, sessionId?: string) {
    if (!spec.memory || !store) throw new KitError('INVALID_CONFIG');
    if ((memoryScope !== undefined && !identifier.safeParse(memoryScope).success) ||
        (sessionId !== undefined && !identifier.safeParse(sessionId).success)) throw new KitError('INVALID_INPUT');
    const address = { project, scope: JSON.stringify([spec.id, spec.version, actor.id, memoryScope ?? '']) };
    const { summarize, autoSummary, retrieval, keys, maxTurns, ttlMs, sessionTtlMs } = spec.memory;
    const useHistory = !!(summarize || autoSummary);
    const repository = store;
    return {
      async recall(sources?: DocumentVersion[], request?: RecallRequest) {
        const current = spec.rag && sessionId && useHistory && (sources
          ? new Map(sources.map(source => [source.documentId, source.revision])) : await versions(spec));
        const allowed = current ? (task: Task) => !!task.sources?.length && task.sources.every(source =>
          current.get(source.documentId) === source.revision && spec.rag!.authorizeRead(actor, source.documentId) === true)
          : undefined;
        const search = request && retrieval;
        const context = await repository.load(address, useHistory ? sessionId : undefined, now(),
          search?.candidates ?? maxTurns!, allowed);
        context.facts = context.facts.filter(entry => keys!.includes(entry.key));
        if (!search || !request) return context;
        return selectMemory(context, search, request, maxTurns!, spec.memory!.maxBytes!, () => {
          if (spec.authorize(actor) !== true ||
            sources?.some(s => spec.rag?.authorizeRead(actor, s.documentId) !== true))
            throw new KitError('FORBIDDEN');
        });
      },
      async remember({ key, value }: Entry) {
        if (!keys!.includes(key) || !validText(value)) throw new KitError('INVALID_INPUT');
        await repository.save(address, '', { key, value }, now(), ttlMs!);
      },
      async summarize(taskId: string, input: unknown, output: unknown) {
        if (!useHistory || !sessionId) return;
        const select = summarize ?? autoSummary!.select;
        const selected = select(structuredClone(input), structuredClone(output));
        if (selected === undefined) return;
        const value = autoSummary ? compress(selected, autoSummary.maxBytes!) : selected;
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

type RecallRequest = { input: unknown; signal: AbortSignal; meter: ReturnType<typeof metering>; budget?: DailyBudget };
type Retrieval = NonNullable<AgentMemory<unknown, unknown>['retrieval']>;

// Extractive summary: prefer sentences sharing terms across the passage, remove
// duplicates and restore original order. Never invent a completion for a cut line.
function compress(value: string, max: number) {
  if (typeof value !== 'string' || !value.isWellFormed() || value.includes('\0') ||
    Buffer.byteLength(value) > 65536) throw new KitError('INVALID_OUTPUT');
  const lines = [...new Set(value.split(/(?<=[。！？.!?])\s+|(?<=[。！？])|\n/u).map(s => s.trim()).filter(Boolean))];
  const counts = new Map<string, number>();
  const rows = lines.map((line, index) => {
    const tokens = new Set(terms(line));
    for (const term of tokens) counts.set(term, (counts.get(term) ?? 0) + 1);
    return { index, line, tokens, score: 0 };
  });
  for (const row of rows) {
    for (const term of row.tokens) row.score += counts.get(term)! - 1;
    row.score /= Math.max(1, row.tokens.size);
  }
  const selected = [];
  for (const row of rows.sort((a, b) => b.score - a.score)) {
    const size = Buffer.byteLength(row.line) + Number(selected.length > 0);
    if (size > max) continue;
    max -= size;
    selected.push(row);
  }
  if (selected.length) return selected.sort((a, b) => a.index - b.index).map(r => r.line).join('\n');
  let prefix = '';
  for (const char of rows[0]?.line ?? '') {
    if (Buffer.byteLength(prefix + char + '…') > max) break;
    prefix += char;
  }
  return prefix && prefix + '…';
}

async function selectMemory(context: MemoryContext, config: Retrieval, request: RecallRequest,
  turns: number, maxBytes: number, authorize: () => void) {
  const { input, meter, signal } = request;
  const query = config.query(structuredClone(input));
  if (!validText(query)) throw new KitError('INVALID_INPUT');
  const items = [
    ...context.facts.map(fact => ({ fact, text: fact.key + ' ' + fact.value })),
    ...context.history.reverse().map(text => ({ fact: undefined, text })),
  ];
  if (!items.length) return context;
  const wanted = new Set(terms(query));
  const scores = items.map(({ text }) => {
    const matches = new Set(terms(text).filter(token => wanted.has(token)));
    return matches.size / Math.max(1, wanted.size);
  });
  const vectorsByIndex = new Map<number, number[]>();
  if (config.embeddings) {
    const texts = [query, ...items.map(item => item.text)];
    let target: number[] | undefined;
    for (let i = 0; i < texts.length; i += 16) {
      meter.outputLimit();
      const { vectors, inputTokens } = await embed(config.embeddings, texts.slice(i, i + 16), signal,
        request.budget, authorize);
      meter.record(inputTokens === undefined ? undefined : { inputTokens, outputTokens: 0 });
      target ??= vectors[0]!;
      for (const [j, vector] of vectors.entries()) {
        if (vector.length !== target.length) throw new KitError('INVALID_OUTPUT');
        if (i + j === 0) continue;
        const pos = i + j - 1;
        if (config.dedupeSimilarity !== undefined) vectorsByIndex.set(pos, vector);
        const similarity = vector.reduce((sum, x, k) => sum + x * target![k]!, 0);
        scores[pos] = 0.3 * scores[pos]! + 0.7 * Math.max(0, similarity);
      }
    }
    authorize();
  }
  const result: MemoryContext = { facts: [], history: [] };
  const selected: number[] = [];
  for (const i of [...items.keys()].sort((a, b) => scores[b]! - scores[a]!)) {
    if (result.facts.length + result.history.length >= config.topK!) break;
    const { fact, text } = items[i]!;
    if (!fact && result.history.length >= turns) continue;
    // Compress only session history. Different explicit preference keys remain independent.
    if (!fact && config.dedupeSimilarity !== undefined) {
      const vector = vectorsByIndex.get(i)!;
      if (selected.some(index => {
        const prior = vectorsByIndex.get(index)!;
        return vector.reduce((sum, x, k) => sum + x * prior[k]!, 0) >= config.dedupeSimilarity!;
      })) continue;
    }
    if (fact) result.facts.push(fact);
    else result.history.push(text);
    if (Buffer.byteLength(JSON.stringify(result)) > maxBytes) {
      if (fact) result.facts.pop();
      else result.history.pop();
    } else if (!fact) selected.push(i);
  }
  result.history = selected.sort((a, b) => b - a).map(i => items[i]!.text);
  return result;
}
