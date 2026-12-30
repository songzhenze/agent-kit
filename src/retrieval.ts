import { KitError, type EmbeddingModel, type Passage, type Reranker } from './types.js';
import type { DailyBudget } from './spend.js';

export type Chunk = { start: number; text: string; vector?: number[] };

// Split on Unicode code points, but keep JS string offsets for exact source.slice(start, end).
export function split(text: string, size: number, overlap: number): Chunk[] {
  const chars = Array.from(text);
  const chunks: Chunk[] = [];
  let offset = 0;
  for (let i = 0; i < chars.length;) {
    let end = Math.min(i + size, chars.length);
    if (end < chars.length) {
      const floor = i + Math.max(overlap + 1, Math.floor(size * 0.6));
      for (let j = end; j >= floor; j--) {
        if (/[\n。！？.!?]/u.test(chars[j - 1]!)) { end = j; break; }
      }
    }
    const part = chars.slice(i, end).join('');
    if (part.trim()) chunks.push({ start: offset, text: part });
    if (chunks.length > 256) throw new KitError('INVALID_INPUT');
    if (end === chars.length) break;
    const next = end - overlap;
    offset += chars.slice(i, next).join('').length;
    i = next;
  }
  return chunks;
}

export async function embed(model: EmbeddingModel, texts: string[], signal: AbortSignal,
  budget: DailyBudget, authorize: () => void) {
  signal.throwIfAborted();
  try {
    const send = () => {
      authorize(); // Recheck after any asynchronous budget lookup.
      return model.embed([...texts], signal);
    };
    const { vectors, inputTokens } = await (budget ? budget.input(signal, send) : send());
    signal.throwIfAborted();
    if (!Array.isArray(vectors) || vectors.length !== texts.length ||
        (inputTokens !== undefined && (!Number.isSafeInteger(inputTokens) || inputTokens < 0)))
      throw new KitError('INVALID_OUTPUT');
    const normalized = vectors.map(vector => {
      if (!Array.isArray(vector) || vector.length !== vectors[0]?.length || vector.length > 4096 ||
          !vector.every(Number.isFinite)) throw new KitError('INVALID_OUTPUT');
      const norm = Math.hypot(...vector);
      if (!norm || !Number.isFinite(norm)) throw new KitError('INVALID_OUTPUT');
      return vector.map(value => value / norm);
    });
    return { vectors: normalized, inputTokens };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof KitError) throw new KitError(error.code);
    throw new KitError('MODEL_ERROR');
  }
}

export function terms(text: string) {
  const normalized = text.normalize('NFKC').toLowerCase();
  const parts = normalized.match(/\p{Script=Han}+|[[\p{L}\p{N}]--\p{Script=Han}]+/gv) ?? [];
  const tokens: string[] = [];
  for (const part of parts) {
    if (!/^\p{Script=Han}/u.test(part)) tokens.push(part);
    else {
      const chars = Array.from(part);
      if (chars.length === 1) tokens.push(part);
      for (let i = 1; i < chars.length; i++) tokens.push(chars[i - 1]! + chars[i]!);
    }
  }
  return tokens;
}

// Compute BM25 statistics only over authorized chunks. Vector search uses unit
// vectors, so the dot product is cosine similarity. Both scores are bounded.
export function ranker(query: string, vector?: number[]) {
  const wanted = new Set(terms(query));
  const frequency = new Map<string, number>();
  const candidates: { passage: Passage; counts: Map<string, number>; length: number }[] = [];
  let total = 0, lengthSum = 0;
  return {
    add(passage: Omit<Passage, 'score'>, embedding?: number[]) {
      if (vector && embedding?.length !== vector.length) throw new KitError('VERSION_CHANGED');
      const similarity = vector ? vector.reduce((sum, n, i) => sum + n * embedding![i]!, 0) : 0;
      const tokens = terms(passage.title + '\n' + passage.text);
      const counts = new Map<string, number>();
      for (const token of tokens) if (wanted.has(token)) counts.set(token, (counts.get(token) ?? 0) + 1);
      for (const key of counts.keys()) frequency.set(key, (frequency.get(key) ?? 0) + 1);
      total++;
      lengthSum += tokens.length;
      if (counts.size || similarity > 0) candidates.push({
        passage: { ...passage, score: Math.min(1, Math.max(0, similarity)) }, counts, length: tokens.length,
      });
    },
    best(topK: number, minScore: number) {
      const idf = (count: number) => Math.log(1 + (total - count + 0.5) / (count + 0.5));
      const weight = Array.from(frequency.values()).reduce((sum, n) => sum + idf(n), 0);
      for (const { passage, length, counts } of candidates) {
        const k = 1.2 * (0.25 + 0.75 * length * total / Math.max(1, lengthSum));
        let bm25 = 0;
        for (const [key, count] of counts) bm25 += idf(frequency.get(key)!) * count * 2.2 / (count + k);
        const lexical = weight ? 1 - Math.exp(-bm25 / weight) : 0;
        passage.score = vector ? 0.35 * lexical + 0.65 * passage.score : lexical;
      }
      return candidates.map(item => item.passage)
        .filter(item => item.score > 0 && item.score >= minScore)
        .sort((a, b) => b.score - a.score || a.documentId.localeCompare(b.documentId, 'en') || a.chunk - b.chunk)
        .slice(0, topK);
    },
  };
}

// Re-score the candidate text independently of corpus frequency. Prefer full
// phrases and adjacent query terms. Ties preserve the first-stage order.
export const localReranker: Reranker = {
  async rerank(query, documents, signal) {
    const tokens = terms(query);
    const wanted = new Set(tokens);
    const pairs = new Set(tokens.slice(1).map((v, i) => tokens[i] + ' ' + v));
    const normalize = (value: string) => value.normalize('NFKC').toLowerCase().trim();
    const results = documents.map((text, index) => {
      signal.throwIfAborted();
      const words = terms(text);
      const matches = new Set(words.filter(word => wanted.has(word)));
      const adjacent = new Set(words.slice(1).map((v, i) => words[i] + ' ' + v).filter(v => pairs.has(v)));
      const phrase = normalize(text).includes(normalize(query));
      const score = 0.5 * matches.size / Math.max(wanted.size, 1) +
        0.25 * adjacent.size / Math.max(pairs.size, 1) + (phrase ? 0.25 : 0);
      return { index, score };
    });
    return { results, inputTokens: 0 };
  },
};

export async function reorder(reranker: Reranker, query: string, pool: Passage[], signal: AbortSignal,
  budget: DailyBudget, verify: () => Promise<void>) {
  let reply;
  try {
    const send = async () => {
      await verify();
      return reranker.rerank(query, pool.map(p => p.title + '\n' + p.text), signal);
    };
    reply = await (budget && reranker !== localReranker ? budget.input(signal, send) : send());
  } catch (error) {
    signal.throwIfAborted();
    throw new KitError(error instanceof KitError ? error.code : 'MODEL_ERROR');
  }
  signal.throwIfAborted();
  const { results, inputTokens } = reply ?? {};
  if (!Array.isArray(results) || results.length !== pool.length ||
    (inputTokens !== undefined && (!Number.isSafeInteger(inputTokens) || inputTokens < 0)))
    throw new KitError('INVALID_OUTPUT');
  const scores = new Map<number, number>();
  for (const item of results) {
    if (!Number.isSafeInteger(item?.index) || !pool[item.index] || scores.has(item.index) ||
      !Number.isFinite(item.score)) throw new KitError('INVALID_OUTPUT');
    scores.set(item.index, item.score);
  }
  const ranked = pool.map((p, i) => ({ ...p, score: scores.get(i)! })).sort((a, b) => b.score - a.score);
  return { ranked, inputTokens };
}
