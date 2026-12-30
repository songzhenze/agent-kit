import { HumanMessage, SystemMessage, isAIMessage } from '@langchain/core/messages';
import { ChatOpenAI } from '@langchain/openai';
import { z } from 'zod';
import { KitError, type EmbeddingModel, type Reranker, type Model, type ModelRequest, type ModelReply, type Usage } from './types.js';

type Options = {
  model: string;
  apiKey: string;
  baseURL?: string;
  method?: 'jsonSchema' | 'functionCalling';
  fetch?: typeof fetch;
};

const tokenCounts = z.object({
  prompt_tokens: z.int().nonnegative(),
  completion_tokens: z.int().nonnegative(),
});
const embeddingUsage = z.object({ prompt_tokens: z.int().nonnegative() }).optional();
const rerankUsage = z.object({ total_tokens: z.int().nonnegative() }).optional();

// Keep only verified counts from rejected responses. Never retain the SDK error or response body.
export class InvalidModelReply extends KitError {
  constructor(readonly usage?: Usage) { super('INVALID_OUTPUT'); }
}

// LangChain can register tracing or console callbacks globally, even when verbose is false.
export function assertPrivateTracing(): void {
  const flags = [
    'LANGCHAIN_VERBOSE', 'LANGCHAIN_TRACING', 'LANGCHAIN_TRACING_V2',
    'LANGSMITH_TRACING', 'LANGSMITH_TRACING_V2',
  ];
  if (flags.some((key) => process.env[key]?.trim().toLowerCase() === 'true')) {
    throw new KitError('INVALID_CONFIG');
  }
}

function endpoint(value: string): string {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || !URL.canParse(value) || /[?#\\\s]/.test(value)) {
    throw new KitError('INVALID_CONFIG');
  }
  const url = new URL(value);
  const local = ['localhost', '[::1]'].includes(url.hostname) || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
  if (url.username || url.password || (url.protocol !== 'https:' && !local)) {
    throw new KitError('INVALID_CONFIG');
  }
  return url.href.replace(/\/+$/, '');
}

function connection(options: Options) {
  if (!options || typeof options !== 'object') throw new KitError('INVALID_CONFIG');
  const { model, apiKey, method = 'jsonSchema', fetch: send = globalThis.fetch } = options;
  if (
    typeof model !== 'string' || !model.trim() || /[\p{Cc}]/u.test(model) ||
    typeof apiKey !== 'string' || !apiKey.trim() || /\p{Cc}/u.test(apiKey) ||
    model.trim() === apiKey.trim() || (apiKey.trim().length >= 8 && model.includes(apiKey.trim())) ||
    typeof send !== 'function' ||
    !['jsonSchema', 'functionCalling'].includes(method)
  ) throw new KitError('INVALID_CONFIG');
  // An explicit default also prevents an ambient OPENAI_BASE_URL from receiving this key.
  const baseURL = endpoint(options.baseURL === undefined ? 'https://api.openai.com/v1' : options.baseURL);
  return { model: model.trim(), apiKey: apiKey.trim(), baseURL, method, send };
}

export function createEmbeddingModel(options: Omit<Options, 'method'>): EmbeddingModel {
  const { model, apiKey, baseURL, send } = connection(options);
  const response = z.object({
    data: z.array(z.object({ index: z.int().nonnegative(), embedding: z.array(z.number()).min(1).max(4096) })),
  });
  async function embed(texts: string[], signal: AbortSignal) {
    assertPrivateTracing();
    signal.throwIfAborted();
    let status: number | undefined;
    let inputTokens: number | undefined;
    try {
      const reply = await send(baseURL + '/embeddings', {
        method: 'POST', redirect: 'error', signal,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
        body: JSON.stringify({ model, input: texts, encoding_format: 'float' }),
      });
      status = reply.status;
      if (!reply.ok) throw new KitError('MODEL_ERROR');
      const body = await reply.json();
      inputTokens = embeddingUsage.parse(body?.usage)?.prompt_tokens;
      const { data } = response.parse(body);
      data.sort((a, b) => a.index - b.index);
      if (texts.length !== data.length || data.some((entry, i) => entry.index !== i))
        throw new KitError('INVALID_OUTPUT');
      return { vectors: data.map(item => item.embedding), inputTokens };
    } catch {
      signal.throwIfAborted();
      if (status && [429, 502, 503, 504].includes(status)) throw new KitError('MODEL_BUSY');
      if (status && status >= 200 && status < 300)
        throw new InvalidModelReply(inputTokens === undefined ? undefined : { inputTokens, outputTokens: 0 });
      throw new KitError('MODEL_ERROR');
    }
  }
  return Object.freeze({ id: JSON.stringify([baseURL, model]), embed });
}

export function createChatModel(options: Options): Model {
  const { model, apiKey, baseURL, method, send } = connection(options);

  async function generate({ system, input, schema, maxTokens, signal, captureRejectedUsage }: ModelRequest): Promise<ModelReply> {
    assertPrivateTracing();
    if (!Number.isSafeInteger(maxTokens) || maxTokens < 1) throw new KitError('INVALID_CONFIG');
    let status: number | undefined;
    let backup: Response | undefined;
    try {
      signal.throwIfAborted();
      const chat = new ChatOpenAI({
        model: model.trim(),
        apiKey: apiKey.trim(),
        maxTokens,
        maxRetries: 0,
        streaming: false,
        useResponsesApi: false,
        modelKwargs: { store: false },
        configuration: {
          baseURL,
          logLevel: 'off',
          maxRetries: 0,
          project: null,
          organization: null,
          fetch: async (url, init) => {
            const response = await send(url, { ...init, redirect: 'error' });
            status = response.status;
            // The SDK may throw on truncation before returning raw metadata. Only
            // keep a local stream branch for daily accounting, parse it on error.
            if (captureRejectedUsage && response.ok) backup = response.clone();
            return response;
          },
        },
      });
      // Function calling only describes the response shape. No executable tools are registered.
      const structured = chat.withStructuredOutput(schema, { method, name: 'result', includeRaw: true });
      const { raw, parsed } = await structured.invoke([
        new SystemMessage(system),
        new HumanMessage(JSON.stringify(input)),
      ], { signal });
      signal.throwIfAborted();

      if (!isAIMessage(raw)) throw new KitError('INVALID_OUTPUT');
      const reason = raw.response_metadata.normalized_finish_reason;
      const expected = method === 'functionCalling' ? 'tool_call' : 'stop';
      if (
        parsed == null || reason !== expected || raw.invalid_tool_calls?.length ||
        (method === 'functionCalling' && (raw.tool_calls?.length !== 1 || raw.tool_calls[0]?.name !== 'result'))
      ) throw new KitError('INVALID_OUTPUT');

      // LangChain's normalized usage_metadata currently drops explicit zeroes.
      const usage = raw.response_metadata.usage;
      if (usage == null || (typeof usage === 'object' && !Object.keys(usage).length)) return { value: parsed };
      const { prompt_tokens: inputTokens, completion_tokens: outputTokens } = tokenCounts.parse(usage);
      return { value: parsed, usage: { inputTokens, outputTokens } };
    } catch {
      // SDK errors can include headers, model output and validation details. Never attach the cause.
      if (signal.aborted || !status) throw new KitError('MODEL_ERROR');
      if ([429, 502, 503, 504].includes(status)) throw new KitError('MODEL_BUSY');
      if (status >= 200 && status < 300) {
        const body = await backup?.json().catch(() => undefined);
        const counts = tokenCounts.safeParse(body?.usage).data;
        throw new InvalidModelReply(counts && { inputTokens: counts.prompt_tokens, outputTokens: counts.completion_tokens });
      }
      throw new KitError('MODEL_ERROR');
    } finally {
      if (backup && !backup.bodyUsed) void backup.body?.cancel().catch(() => {});
    }
  }
  return Object.freeze({ name: model.trim(), generate });
}

// Deterministic token estimates keep offline fixtures independent of a tokenizer and network.
export function fakeModel(answer: (request: ModelRequest) => unknown | Promise<unknown>): Model {
  const tokens = (value: unknown) => Math.ceil(Buffer.byteLength(JSON.stringify(value) ?? '') / 4);
  async function generate(request: ModelRequest): Promise<ModelReply> {
    try {
      request.signal.throwIfAborted();
      const value = await answer(request);
      request.signal.throwIfAborted();
      return {
        value,
        usage: { inputTokens: tokens([request.system, request.input]), outputTokens: tokens(value) },
      };
    } catch (error) {
      throw new KitError(error instanceof KitError ? error.code : 'MODEL_ERROR');
    }
  }
  return Object.freeze({ name: 'fake', generate });
}

// Compatible with providers returning results[].{index,relevance_score}.
export function createReranker(options: Omit<Options, 'method'>): Reranker {
  const { model, apiKey, baseURL, send } = connection(options);
  const schema = z.object({
    results: z.array(z.object({ index: z.int().nonnegative(), relevance_score: z.number() })),
  });
  async function rerank(query: string, documents: readonly string[], signal: AbortSignal) {
    assertPrivateTracing();
    signal.throwIfAborted();
    let status: number | undefined;
    let inputTokens: number | undefined;
    try {
      const response = await send(baseURL + '/rerank', {
        method: 'POST', redirect: 'error', signal,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
        body: JSON.stringify({ model, query, documents, top_n: documents.length }),
      });
      status = response.status;
      if (!response.ok) throw new KitError('MODEL_ERROR');
      const body = await response.json();
      inputTokens = rerankUsage.parse(body?.usage)?.total_tokens;
      const { results } = schema.parse(body);
      return { results: results.map(r => ({ index: r.index, score: r.relevance_score })), inputTokens };
    } catch {
      signal.throwIfAborted();
      if (status && [429, 502, 503, 504].includes(status)) throw new KitError('MODEL_BUSY');
      if (status && status >= 200 && status < 300)
        throw new InvalidModelReply(inputTokens === undefined ? undefined : { inputTokens, outputTokens: 0 });
      throw new KitError('MODEL_ERROR');
    }
  }
  return Object.freeze({ rerank });
}
