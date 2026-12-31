import type { ZodType } from 'zod';

export type Code =
  | 'INVALID_CONFIG' | 'INVALID_INPUT' | 'INVALID_OUTPUT' | 'NOT_FOUND' | 'FORBIDDEN'
  | 'CONFLICT' | 'VERSION_CHANGED' | 'EXPIRED' | 'CANCELLED' | 'TIMEOUT' | 'BUSY'
  | 'USER_LIMIT' | 'BUDGET_EXCEEDED' | 'MODEL_BUSY' | 'MODEL_ERROR' | 'TOOL_ERROR' | 'STALE_ACTION'
  | 'UNCERTAIN' | 'NOT_APPLIED' | 'NO_EVIDENCE' | 'INTERNAL_ERROR';

export class KitError extends Error {
  constructor(readonly code: Code) {
    super(code);
    this.name = 'KitError';
  }
}

export type CollaborationStep =
  | { phase: 'decompose' }
  | { phase: 'aggregate' }
  | { phase: 'delegate'; role: string; subtask: number };

export interface ModelRequest {
  system: string;
  input: unknown;
  schema: ZodType;
  maxTokens: number;
  signal: AbortSignal;
  /** Local routing metadata, excluded from the built-in provider request. */
  collaboration?: CollaborationStep;
  /** Read usage even when the SDK rejects a truncated completion. Never sent to the model. */
  captureRejectedUsage?: boolean;
}

export type Usage = { inputTokens: number; outputTokens: number; estimatedCost?: number };
export type ProtectionDetail =
  | { kind: 'rate_limit'; scope: 'user' | 'runtime'; reason: 'concurrency' | 'per_minute' }
  | { kind: 'task_budget'; agent: string; taskId: string; usage?: Usage }
  | { kind: 'daily_warning' | 'daily_limit' | 'daily_blocked'; day: string; spent: number; limit: number }
  | { kind: 'usage_missing' | 'accounting_error'; day: string };
export type ProtectionEvent = { project: string; at: number } & ProtectionDetail;
export interface ModelReply { value: unknown; usage?: Usage }
export interface Model { readonly name: string; generate(request: ModelRequest): Promise<ModelReply> }

export type Status = 'running' | 'waiting' | 'resuming' | 'executing' | 'succeeded' |
  'rejected' | 'expired' | 'cancelled' | 'uncertain' | 'failed';

export type TraceSpan = {
  seq: number;
  stage: 'retrieve' | 'rerank' | 'recall' | 'model' | 'plan' | 'tool' | 'validate' | 'sources' | 'summarize' |
    'resume' | 'precondition' | 'execute';
  startedAt: number;
  durationMs: number;
  status: 'ok' | 'error';
  phase?: CollaborationStep['phase'];
  role?: string;
  subtask?: number;
  tool?: string;
  attempt?: number;
  count?: number;
  error?: Code;
};

export type Task = {
  trace?: TraceSpan[];
  id: string;
  project: string;
  agent: string;
  version: string;
  requestKey: string;
  status: Status;
  createdAt: number;
  updatedAt: number;
  revision: number;
  fingerprint?: string;
  owner?: string;
  model?: string;
  action?: string;
  result?: unknown;
  receipt?: unknown;
  expiresAt?: number;
  reviewer?: string;
  approved?: boolean;
  reconciliation?: { by: string; at: number; applied: boolean; evidenceId: string };
  decidedAt?: number;
  error?: Code;
  usage?: Usage;
  metrics?: { steps: number; calls: number; reads: number; elapsedMs: number };
  // Only registered tool names and counts. Plans, arguments and observations stay in memory.
  rounds?: { planSize: number; tool?: string }[];
  // All documents supplied to the model govern subsequent access, even if not quoted.
  sources?: DocumentVersion[];
  citations?: Citation[];
};

export interface Actor {
  readonly id: string;
  readonly roles: readonly string[];
}

export interface RunContext {
  readonly project: string;
  readonly runId: string;
  readonly signal: AbortSignal;
  readonly actor: Actor;
}

export type ActionContext = RunContext & { readonly idempotencyKey: string };
export type Awaitable<T> = T | Promise<T>;

export interface Action<T> {
  name: string;
  authorize(actor: Actor): boolean;
  // Recheck the reviewed snapshot against current data; never perform writes here.
  current(payload: T, context: RunContext): Awaitable<boolean>;
  // Resolve with a non-null JSON receipt only after a confirmed write. Reject on failure.
  execute(payload: T, context: ActionContext): Promise<unknown>;
}

export interface Reader<I, R> {
  name: string;
  output: ZodType<R>;
  read(input: I, context: RunContext): Promise<unknown>;
}

export interface ReadTool<I = unknown, R = unknown> extends Reader<I, R> {
  description: string;
  input: ZodType<I>;
  authorize(actor: Actor, input: I): boolean;
}

export interface Planning {
  tools: readonly ReadTool[];
  maxRounds?: number;
}

export type Observation = { tool: string; input: unknown; output: unknown };

// Only the coordinator can publish a result, use persistent context or propose an action.
export interface Role<I = unknown, O = unknown> {
  name: string;
  description: string;
  system: string;
  input: ZodType<I>;
  output: ZodType<O>;
  authorize(actor: Actor, input: I): boolean;
  planning?: Planning;
  validate?(output: O, input: I, observations: readonly Observation[]): boolean;
}

export type Assignment = { role: string; input: unknown };
export type Contribution = Assignment & { output: unknown };

export interface Collaboration<I> {
  roles: readonly Role[];
  maxTasks?: number;
  // Check coverage and bind model-selected inputs to the original request before dispatch.
  validatePlan?(tasks: readonly Assignment[], input: I): boolean;
}

export interface AgentMemory<I, O> {
  keys?: readonly string[];
  ttlMs?: number;
  maxBytes?: number;
  maxTurns?: number;
  sessionTtlMs?: number;
  // Opt in with an explicit projection of text safe to retain.
  autoSummary?: { select(input: I, output: O): string | undefined; maxBytes?: number };
  retrieval?: { query(input: I): string; embeddings?: EmbeddingModel; candidates?: number; topK?: number; dedupeSimilarity?: number };
  // Return only a short, safe summary for the current session.
  summarize?(input: I, output: O): string | undefined;
}

export type MemoryScope = { actor: Actor; memoryScope?: string };
export type MemoryContext = { facts: { key: string; value: string }[]; history: string[] };

export interface EmbeddingModel {
  readonly id: string;
  embed(texts: string[], signal: AbortSignal): Promise<{ vectors: number[][]; inputTokens?: number }>;
}

export type KnowledgeDocument = { id: string; title: string; text: string };
export type DocumentVersion = { documentId: string; revision: string };
export type Passage = DocumentVersion & {
  title: string; chunk: number; start: number; text: string; score: number;
};
export type Citation = Omit<Passage, 'score' | 'text'> & { end: number };
export type Evidence = Citation & { quote: string };

export interface Reranker {
  rerank(query: string, documents: readonly string[], signal: AbortSignal): Promise<{
    results: { index: number; score: number }[]; inputTokens?: number;
  }>;
}

export interface RagOptions<I> {
  reranker?: Reranker;
  candidateK?: number;
  query(input: I): string;
  authorizeRead(actor: Actor, documentId: string): boolean;
  authorizeWrite(actor: Actor, documentId: string): boolean;
  embeddings?: EmbeddingModel;
  chunkSize?: number;
  overlap?: number;
  topK?: number;
  minScore?: number;
  maxBytes?: number;
}

export interface Definition<I, O, R = undefined> {
  id: string;
  version: string;
  input: ZodType<I>;
  output: ZodType<O>;
  system: string;
  authorize(actor: Actor): boolean;
  reader?: Reader<I, R>;
  planning?: Planning;
  collaboration?: Collaboration<I>;
  memory?: AgentMemory<I, O>;
  rag?: RagOptions<I>;
  validate?(output: O, input: I, source: R, observations: readonly Observation[], evidence: readonly Evidence[],
    contributions: readonly Contribution[]): boolean;
  action?: Action<O>;
}
