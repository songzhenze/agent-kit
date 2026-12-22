import { KitError, type Task, type Usage } from './types.js';
import { z } from 'zod';

const pricing = z.strictObject({
  inputPerMillion: z.number().nonnegative(),
  outputPerMillion: z.number().nonnegative(),
  maxCost: z.number().positive(),
}).refine(({ inputPerMillion, outputPerMillion }) => inputPerMillion > 0 || outputPerMillion > 0);

export interface Limits {
  timeoutMs: number;
  approvalTtlMs: number;
  concurrency: number;
  perMinute: number;
  maxSteps: number;
  maxInputBytes: number;
  maxOutputTokens: number;
  readRetries: number;
  // Optional: both input and output must be reported, or the result is blocked.
  maxTotalTokens?: number;
  // All three amounts must use the same currency. This is a per-task estimate.
  cost?: Readonly<z.infer<typeof pricing>>;
}

export function limits(overrides?: Partial<Limits>): Limits {
  const values: Limits = {
    timeoutMs: 15_000, approvalTtlMs: 86_400_000, concurrency: 4, perMinute: 60,
    maxSteps: 6, maxInputBytes: 32_768, maxOutputTokens: 1024, readRetries: 1,
    ...overrides,
  };
  for (const [key, n] of Object.entries(values)) {
    if (key === 'cost') continue;
    if (!Number.isSafeInteger(n) || n < (key === 'readRetries' ? 0 : 1) || n > 2147483647)
      throw new KitError('INVALID_CONFIG');
  }
  if (values.cost !== undefined) {
    const parsed = pricing.safeParse(values.cost);
    if (!parsed.success) throw new KitError('INVALID_CONFIG');
    values.cost = Object.freeze(parsed.data);
  }
  if (values.readRetries > 3) throw new KitError('INVALID_CONFIG');
  return Object.freeze(values);
}

// Compare decimal prices in common integer units so e.g. 0.1 + 0.2 fits a 0.3 budget.
function prices(cost: NonNullable<Limits['cost']>) {
  function decimal(n: number) {
    const [mantissa, exponent] = n.toExponential().split('e');
    const digits = mantissa!.replace('.', '');
    return { amount: BigInt(digits), places: digits.length - 1 - Number(exponent) };
  }
  const input = decimal(cost.inputPerMillion);
  const output = decimal(cost.outputPerMillion);
  const cap = decimal(cost.maxCost);
  const scale = Math.max(input.places, output.places, cap.places);
  const units = (v: typeof input) => v.amount * 10n ** BigInt(scale - v.places);
  return { input: units(input), output: units(output), cap: units(cap) * 1_000_000n, scale: scale + 6 };
}

export function metering(limit: Limits, prior?: Task['metrics']) {
  const started = performance.now();
  const rate = limit.cost && prices(limit.cost);
  let { steps, reads, calls } = prior ?? { steps: 0, reads: 0, calls: 0 };
  let usage: Usage | undefined;
  function requireStep() {
    if (steps >= limit.maxSteps) throw new KitError('BUDGET_EXCEEDED');
  }
  return {
    requireStep,
    // The provider reports input tokens only after generation. Recheck both charges in record().
    outputLimit() {
      const tokens = Math.min(limit.maxOutputTokens, limit.maxTotalTokens ?? Infinity);
      if (!rate?.output) return tokens;
      const affordable = rate.cap / rate.output;
      if (!affordable) throw new KitError('BUDGET_EXCEEDED');
      return Math.min(tokens, Number(affordable));
    },
    charge(kind: 'read' | 'model' | 'write' | 'review') {
      requireStep();
      steps++;
      if (kind === 'read') reads++;
      if (kind === 'model') calls++;
    },
    record(value?: Usage) {
      if (!value && (rate || limit.maxTotalTokens)) throw new KitError('BUDGET_EXCEEDED');
      if (value) {
        const { inputTokens, outputTokens } = value;
        if (![inputTokens, outputTokens].every((n) => Number.isSafeInteger(n) && n >= 0))
          throw new KitError('INVALID_OUTPUT');
        usage = { inputTokens, outputTokens };
        if (rate) {
          const cost = rate.input * BigInt(inputTokens) + rate.output * BigInt(outputTokens);
          const estimate = Number(String(cost) + 'e' + String(-rate.scale));
          if (!Number.isFinite(estimate) || (cost > 0n && estimate === 0)) throw new KitError('BUDGET_EXCEEDED');
          usage.estimatedCost = estimate;
          if (cost > rate.cap) throw new KitError('BUDGET_EXCEEDED');
        }
      }
      if (usage && ((limit.maxTotalTokens && usage.inputTokens + usage.outputTokens > limit.maxTotalTokens)
          || usage.outputTokens > limit.maxOutputTokens)) throw new KitError('BUDGET_EXCEEDED');
    },
    snapshot() {
      const elapsedMs = (prior?.elapsedMs ?? 0) + Math.round(performance.now() - started);
      return { metrics: { steps, calls, reads, elapsedMs }, ...(usage && { usage }) };
    },
  };
}

export function gate(limit: Limits) {
  const calls: number[] = [];
  let active = 0;
  return async function enter<T>(work: () => Promise<T>): Promise<T> {
    const now = performance.now();
    while (calls.length && calls[0]! <= now - 60_000) calls.shift();
    if (active >= limit.concurrency || calls.length >= limit.perMinute) throw new KitError('BUSY');
    calls.push(now);
    active++;
    try { return await work(); } finally { active--; }
  };
}

// The abort signal reaches the connector. The race also bounds callers of an
// uncooperative connector. A timed-out write must be reconciled, never retried.
export async function bounded<T>(
  ms: number, external: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new KitError('TIMEOUT')), ms);
  const cancel = () => controller.abort(new KitError('CANCELLED'));
  if (external?.aborted) cancel();
  else external?.addEventListener('abort', cancel, { once: true });
  const { signal } = controller;
  try {
    signal.throwIfAborted();
    const stopped = new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    return await Promise.race([stopped, work(signal)]);
  } finally {
    clearTimeout(timer);
    external?.removeEventListener('abort', cancel);
  }
}
