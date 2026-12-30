import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { bounded, type Limits, type metering } from './limits.js';
import { tracer } from './trace.js';
import type { DailyBudget } from './spend.js';
import { embed, ranker, reorder, split, type Chunk } from './retrieval.js';
import {
  KitError, type Actor, type Citation, type Definition, type DocumentVersion, type KnowledgeDocument,
  type Passage, type RagOptions,
} from './types.js';

type Query = (sql: string, values: string[]) => Promise<Record<string, unknown>[]>;
type Spec = Definition<unknown, unknown, unknown>;
type Scope = { project: string; agent: string; version: string };
type Index = { title: string; encoder: string | null; chunks: Chunk[] };

// A document and every chunk/version of its index change in a single SQL statement.
export const knowledgeSchema = `
  CREATE TABLE IF NOT EXISTS agent_kit_knowledge (
    project TEXT NOT NULL, agent TEXT NOT NULL, version TEXT NOT NULL,
    document_id TEXT NOT NULL, revision TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY (project, agent, version, document_id)
  );
`;

export function knowledgeRepository(query: Query) {
  async function run(sql: string, scope: Scope, ...args: string[]) {
    try { return await query(sql, [scope.project, scope.agent, scope.version, ...args]); }
    catch { throw new KitError('INTERNAL_ERROR'); }
  }
  const table = 'agent_kit_knowledge';
  const where = 'project=$1 AND agent=$2 AND version=$3';
  return {
    async save(scope: Scope, id: string, index: Index) {
      const revision = randomUUID();
      await run(`INSERT INTO ${table}(project,agent,version,document_id,revision,payload)
        VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT(project,agent,version,document_id)
        DO UPDATE SET revision=excluded.revision, payload=excluded.payload`, scope, id, revision, JSON.stringify(index));
      return { documentId: id, revision, chunks: index.chunks.length };
    },
    async remove(scope: Scope, id: string) {
      const rows = await run(`DELETE FROM ${table} WHERE ${where} AND document_id=$4 RETURNING document_id`, scope, id);
      return rows.length === 1;
    },
    async versions(scope: Scope) {
      const rows = await run(`SELECT document_id,revision FROM ${table} WHERE ${where} ORDER BY document_id`, scope);
      return new Map(rows.map(row => [String(row.document_id), String(row.revision)]));
    },
    async load(scope: Scope, id: string, revision: string): Promise<Index> {
      const [row] = await run(`SELECT payload FROM ${table} WHERE ${where} AND document_id=$4 AND revision=$5`,
        scope, id, revision);
      if (!row) throw new KitError('VERSION_CHANGED');
      try { return JSON.parse(String(row.payload)); }
      catch { throw new KitError('INTERNAL_ERROR'); }
    },
  };
}

type Repository = ReturnType<typeof knowledgeRepository>;
const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/);
const text = z.string().refine(value => !!value.trim() && !value.includes('\0') && value.isWellFormed());
const document = z.strictObject({
  id, title: text.max(160), text: text.refine(value => Buffer.byteLength(value) <= 262_144),
});
const queryText = text.max(2048);
const settings = z.strictObject({
  query: z.custom<RagOptions<unknown>['query']>(v => typeof v === 'function'),
  authorizeRead: z.custom<RagOptions<unknown>['authorizeRead']>(v => typeof v === 'function'),
  authorizeWrite: z.custom<RagOptions<unknown>['authorizeWrite']>(v => typeof v === 'function'),
  chunkSize: z.int().min(32).max(2048).default(480),
  overlap: z.int().nonnegative().optional(),
  reranker: z.custom<NonNullable<RagOptions<unknown>['reranker']>>(v =>
    !!v && typeof v === 'object' && 'rerank' in v && typeof v.rerank === 'function').optional(),
  candidateK: z.int().min(1).max(100).optional(),
  topK: z.int().min(1).max(20).default(4),
  minScore: z.number().min(0).max(1).default(0.2),
  maxBytes: z.int().min(64).max(65536).default(8192),
  embeddings: z.custom<NonNullable<RagOptions<unknown>['embeddings']>>(v =>
    !!v && typeof v === 'object' && 'id' in v && typeof v.id === 'string' && !!v.id.trim() &&
      'embed' in v && typeof v.embed === 'function').optional(),
});

export function checkRag(config: RagOptions<unknown>, store?: Repository) {
  const parsed = settings.safeParse(config).data;
  if (!store || !parsed) throw new KitError('INVALID_CONFIG');
  const overlap = parsed.overlap ?? Math.floor(parsed.chunkSize / 8);
  if (overlap >= parsed.chunkSize) throw new KitError('INVALID_CONFIG');
  if (parsed.candidateK && (!parsed.reranker || parsed.candidateK < parsed.topK))
    throw new KitError('INVALID_CONFIG');
  const candidateK = parsed.candidateK ?? (parsed.reranker ? parsed.topK * 4 : parsed.topK);
  return Object.freeze({ ...parsed, overlap, candidateK });
}

type Access = { actor: Actor; signal?: AbortSignal };
type Meter = ReturnType<typeof metering>;

export function knowledgeBase(project: string, storage: Repository | undefined, limit: Limits,
  resolve: (name: string, actor: Actor) => { spec: Spec; actor: Actor }, budget?: DailyBudget) {
  function open(spec: Spec) {
    if (!storage || !spec.rag) throw new KitError('INVALID_CONFIG');
    const store = storage;
    const scope = { project, agent: spec.id, version: spec.version };
    const config = spec.rag;
    const { embeddings, authorizeRead, authorizeWrite } = config;

    function writable(actor: Actor, documentId: string) {
      if (!id.safeParse(documentId).success) throw new KitError('INVALID_INPUT');
      if (authorizeWrite(actor, documentId) !== true) throw new KitError('FORBIDDEN');
    }

    async function upsert(value: KnowledgeDocument, actor: Actor, signal: AbortSignal) {
      const doc = document.safeParse(value).data;
      if (!doc) throw new KitError('INVALID_INPUT');
      writable(actor, doc.id);
      const chunks = split(doc.text, config.chunkSize!, config.overlap!);
      if (embeddings) {
        for (let i = 0; i < chunks.length; i += 16) {
          const batch = chunks.slice(i, i + 16);
          const { vectors } = await embed(embeddings, batch.map(item => item.text), signal, budget,
            () => writable(actor, doc.id));
          batch.forEach((chunk, j) => { chunk.vector = vectors[j]!; });
          if (vectors[0]!.length !== chunks[0]!.vector!.length) throw new KitError('INVALID_OUTPUT');
        }
      }
      signal.throwIfAborted();
      writable(actor, doc.id);
      return store.save(scope, doc.id, { title: doc.title, encoder: embeddings?.id ?? null, chunks });
    }

    async function retrieve(query: string, actor: Actor, signal: AbortSignal, meter?: Meter) {
      const versions = await store.versions(scope);
      const allowed = [...versions].filter(([key]) => authorizeRead(actor, key) === true);
      if (!allowed.length) return [];
      let vector: number[] | undefined;
      if (embeddings) {
        const { vectors, inputTokens } = await embed(embeddings, [query], signal, budget, () => {
          if (spec.authorize(actor) !== true || !allowed.some(([key]) => authorizeRead(actor, key) === true))
            throw new KitError('FORBIDDEN');
        });
        meter?.record(inputTokens === undefined ? undefined : { inputTokens, outputTokens: 0 });
        vector = vectors[0];
      }
      const rank = ranker(query, vector);
      for (const [documentId, revision] of allowed) {
        signal.throwIfAborted();
        const index = await store.load(scope, documentId, revision);
        if (index.encoder !== (embeddings?.id ?? null)) throw new KitError('VERSION_CHANGED');
        index.chunks.forEach(({ text, start, vector }, i) => {
          rank.add({ documentId, revision, title: index.title, text, start, chunk: i + 1 }, vector);
        });
      }
      signal.throwIfAborted();
      return rank.best(config.candidateK!, config.minScore!).filter(item => authorizeRead(actor, item.documentId) === true);
    }

    async function search(value: string, actor: Actor, signal: AbortSignal, meter?: Meter, trace = tracer()): Promise<Passage[]> {
      const query = queryText.safeParse(value).data;
      if (!query) throw new KitError('INVALID_INPUT');
      const stage = { stage: 'retrieve' as const, count: 0 };
      const pool = await trace.run(stage, signal, async () => {
        const hits = await retrieve(query, actor, signal, meter);
        stage.count = hits.length;
        if (meter && !hits.length) throw new KitError('NO_EVIDENCE');
        return hits;
      });
      const { reranker } = config;
      if (!reranker || !pool.length) return pool;
      return trace.run({ stage: 'rerank', count: pool.length }, signal, async () => {
        async function verify() {
          if (!await current(pool)) throw new KitError('VERSION_CHANGED');
          signal.throwIfAborted();
          if (spec.authorize(actor) !== true || pool.some(p => authorizeRead(actor, p.documentId) !== true))
            throw new KitError('FORBIDDEN');
        }
        meter?.outputLimit();
        const { ranked, inputTokens } = await reorder(reranker, query, pool, signal, budget, verify);
        meter?.record(inputTokens === undefined ? undefined : { inputTokens, outputTokens: 0 });
        await verify();
        return ranked.slice(0, config.topK!);
      });
    }

    async function list(actor: Actor, signal: AbortSignal) {
      const items = [];
      for (const [documentId, revision] of await store.versions(scope)) {
        signal.throwIfAborted();
        if (authorizeRead(actor, documentId) !== true) continue;
        const { title, chunks } = await store.load(scope, documentId, revision);
        items.push({ documentId, revision, title, chunks: chunks.length });
      }
      return items.filter(item => authorizeRead(actor, item.documentId) === true);
    }

    async function current(sources: DocumentVersion[]) {
      const versions = await store.versions(scope);
      return sources.every(({ documentId, revision }) => versions.get(documentId) === revision);
    }

    async function evidence(citations: Citation[], actor: Actor) {
      const result = [];
      for (const location of citations) {
        const { documentId, revision, chunk, start, end } = location;
        if (authorizeRead(actor, documentId) !== true) throw new KitError('FORBIDDEN');
        const index = await store.load(scope, documentId, revision);
        const part = index.chunks[chunk - 1];
        if (!part || start < part.start || end > part.start + part.text.length || start >= end)
          throw new KitError('VERSION_CHANGED');
        result.push({ ...location, quote: part.text.slice(start - part.start, end - part.start) });
      }
      return result;
    }

    async function remove(documentId: string, actor: Actor) {
      writable(actor, documentId);
      return store.remove(scope, documentId);
    }
    return { list, search, upsert, remove, current, evidence, versions: () => store.versions(scope) };
  }

  // Maintenance is never exposed as a model tool or as an HTTP task.
  const knowledge = {
    async list(name: string, options: Access) {
      const { actor, spec } = resolve(name, options.actor);
      if (spec.authorize(actor) !== true) throw new KitError('FORBIDDEN');
      return bounded(limit.timeoutMs, options.signal, signal => open(spec).list(actor, signal));
    },
    async upsert(name: string, doc: KnowledgeDocument, options: Access) {
      const { actor, spec } = resolve(name, options.actor);
      return bounded(limit.timeoutMs, options.signal, signal => open(spec).upsert(doc, actor, signal));
    },
    async remove(name: string, documentId: string, options: { actor: Actor }) {
      const { actor, spec } = resolve(name, options.actor);
      return open(spec).remove(documentId, actor);
    },
    async search(name: string, query: string, options: Access) {
      const { actor, spec } = resolve(name, options.actor);
      if (spec.authorize(actor) !== true) throw new KitError('FORBIDDEN');
      return bounded(limit.timeoutMs, options.signal, signal => open(spec).search(query, actor, signal));
    },
  };
  return { open, knowledge };
}
