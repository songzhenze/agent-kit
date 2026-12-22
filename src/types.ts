import type { ZodType } from 'zod';

export type Code =
  | 'INVALID_CONFIG' | 'INVALID_INPUT' | 'INVALID_OUTPUT' | 'NOT_FOUND' | 'FORBIDDEN'
  | 'CONFLICT' | 'VERSION_CHANGED' | 'EXPIRED' | 'CANCELLED' | 'TIMEOUT' | 'BUSY'
  | 'BUDGET_EXCEEDED' | 'MODEL_BUSY' | 'MODEL_ERROR' | 'TOOL_ERROR' | 'STALE_ACTION'
  | 'UNCERTAIN' | 'NOT_APPLIED' | 'INTERNAL_ERROR';

export class KitError extends Error {
  constructor(readonly code: Code) {
    super(code);
    this.name = 'KitError';
  }
}

export interface ModelRequest {
  system: string;
  input: unknown;
  schema: ZodType;
  maxTokens: number;
  signal: AbortSignal;
}

export type Usage = { inputTokens: number; outputTokens: number; estimatedCost?: number };
export interface ModelReply { value: unknown; usage?: Usage }
export interface Model { readonly name: string; generate(request: ModelRequest): Promise<ModelReply> }

export type Status = 'running' | 'waiting' | 'resuming' | 'executing' | 'succeeded' |
  'rejected' | 'expired' | 'cancelled' | 'uncertain' | 'failed';

export type Task = {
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

export interface Definition<I, O, R = undefined> {
  id: string;
  version: string;
  input: ZodType<I>;
  output: ZodType<O>;
  system: string;
  authorize(actor: Actor): boolean;
  reader?: Reader<I, R>;
  validate?(output: O, input: I, source: R): boolean;
  action?: Action<O>;
}
