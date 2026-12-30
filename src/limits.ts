import { KitError, type ProtectionDetail, type Task, type Usage } from './types.js';
import { z } from 'zod';

const pricing = z.strictObject({
  inputPerMillion: z.number().nonnegative(),
  outputPerMillion: z.number().nonnegative(),
  maxCost: z.number().positive().optional(),
  maxDailyCost: z.number().positive().optional(),
  warnPercent: z.int().min(1).max(100).optional(),
  timeZone: z.string().min(1).refine(timeZone => {
    try { new Intl.DateTimeFormat('en', { timeZone }); return true; } catch { return false; }
  }).optional(),
}).refine(c => (c.inputPerMillion > 0 || c.outputPerMillion > 0) &&
  (c.maxDailyCost !== undefined || (c.maxCost !== undefined && !c.warnPercent && !c.timeZone)));

const perUser = z.strictObject({
  concurrency: z.int().positive().default(3),
  perMinute: z.int().positive().default(20),
});

export interface Limits {
  timeoutMs: number;
  approvalTtlMs: number;
  concurrency: number;
  perMinute: number;
  // Shared service principals have no individual user identity.
  perUser?: false | Readonly<Partial<z.infer<typeof perUser>>>;
  maxSteps: number;
  maxInputBytes: number;
  maxOutputTokens: number;
  readRetries: number;
  // Optional: both input and output must be reported, or the result is blocked.
  maxTotalTokens?: number;
  // All amounts use a single currency. Daily totals are shared by project.
  cost?: Readonly<z.infer<typeof pricing>>;
}

export function limits(overrides?: Partial<Limits>): Limits {
  const values: Limits = {
    timeoutMs: 15_000, approvalTtlMs: 86_400_000, concurrency: 4, perMinute: 60,
    maxSteps: 6, maxInputBytes: 32_768, maxOutputTokens: 1024, readRetries: 1,
    ...overrides,
  };
  for (const [key, n] of Object.entries(values)) {
    if (key === 'cost' || key === 'perUser') continue;
    if (!Number.isSafeInteger(n) || n < (key === 'readRetries' ? 0 : 1) || n > 2147483647)
      throw new KitError('INVALID_CONFIG');
  }
  if (values.cost !== undefined) {
    const parsed = pricing.safeParse(values.cost);
    if (!parsed.success) throw new KitError('INVALID_CONFIG');
    values.cost = Object.freeze(parsed.data);
  }
  if (values.readRetries > 3) throw new KitError('INVALID_CONFIG');
  if (values.perUser !== false) {
    const parsed = perUser.safeParse(values.perUser === undefined ? {} : values.perUser);
    if (!parsed.success) throw new KitError('INVALID_CONFIG');
    values.perUser = Object.freeze(parsed.data);
  }
  return Object.freeze(values);
}

// Compare decimal prices in common integer units so e.g. 0.1 + 0.2 fits a 0.3 budget.
export function prices(cost: NonNullable<Limits['cost']>) {
  function decimal(n: number) {
    const [mantissa, exponent] = n.toExponential().split('e');
    const digits = mantissa!.replace('.', '');
    return { amount: BigInt(digits), places: digits.length - 1 - Number(exponent) };
  }
  const input = decimal(cost.inputPerMillion);
  const output = decimal(cost.outputPerMillion);
  const cap = decimal(cost.maxCost ?? 0);
  const scale = Math.max(0, input.places, output.places, cap.places);
  const units = (v: typeof input) => v.amount * 10n ** BigInt(scale - v.places);
  return { input: units(input), output: units(output), cap: units(cap) * 1_000_000n, scale: scale + 6 };
}

export function metering(limit: Limits, prior?: Task['metrics']) {
  const started = performance.now();
  const rate = limit.cost && prices(limit.cost);
  let { steps, reads, calls } = prior ?? { steps: 0, reads: 0, calls: 0 };
  let usage: Usage | undefined;
  let spent = 0n;
  function requireStep(count = 1) {
    if (steps + count > limit.maxSteps) throw new KitError('BUDGET_EXCEEDED');
  }
  return {
    requireStep,
    remainingSteps: () => limit.maxSteps - steps,
    // The provider reports input tokens only after generation. Recheck both charges in record().
    outputLimit() {
      const remaining = (limit.maxTotalTokens ?? Infinity) - (usage?.inputTokens ?? 0) - (usage?.outputTokens ?? 0);
      const tokens = Math.min(limit.maxOutputTokens, remaining);
      if (tokens < 1) throw new KitError('BUDGET_EXCEEDED');
      if (!rate?.output || !rate.cap) return tokens;
      const affordable = (rate.cap - spent) / rate.output;
      if (affordable < 1n) throw new KitError('BUDGET_EXCEEDED');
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
        usage = {
          inputTokens: (usage?.inputTokens ?? 0) + inputTokens,
          outputTokens: (usage?.outputTokens ?? 0) + outputTokens,
        };
        if (!Number.isSafeInteger(usage.inputTokens) || !Number.isSafeInteger(usage.outputTokens))
          throw new KitError('INVALID_OUTPUT');
        if (rate) {
          spent = rate.input * BigInt(usage.inputTokens) + rate.output * BigInt(usage.outputTokens);
          const estimate = Number(String(spent) + 'e' + String(-rate.scale));
          if (!Number.isFinite(estimate) || (spent > 0n && estimate === 0)) throw new KitError('BUDGET_EXCEEDED');
          usage.estimatedCost = estimate;
          if (rate.cap && spent > rate.cap) throw new KitError('BUDGET_EXCEEDED');
        }
        if (outputTokens > limit.maxOutputTokens ||
            (limit.maxTotalTokens && usage.inputTokens + usage.outputTokens > limit.maxTotalTokens))
          throw new KitError('BUDGET_EXCEEDED');
      }
    },
    snapshot() {
      const elapsedMs = (prior?.elapsedMs ?? 0) + Math.round(performance.now() - started);
      return { metrics: { steps, calls, reads, elapsedMs }, ...(usage && { usage }) };
    },
  };
}

type Rejection = Extract<ProtectionDetail, { kind: 'rate_limit' }>;

export function gate(limit: Limits, report?: (event: Rejection) => void, clock = () => performance.now()) {
  const calls: { at: number; user?: string }[] = [];
  const running = new Map<string, number>();
  let active = 0;
  function reject(scope: Rejection['scope'], reason: Rejection['reason']): never {
    report?.({ kind: 'rate_limit', scope, reason });
    throw new KitError(scope === 'user' ? 'USER_LIMIT' : 'BUSY');
  }
  return async function enter<T>(work: () => Promise<T>, actorId?: string): Promise<T> {
    const now = clock();
    while (calls.length && calls[0]!.at <= now - 60_000) calls.shift();
    const user = limit.perUser ? actorId : undefined;
    if (user && limit.perUser) {
      if ((running.get(user) ?? 0) >= limit.perUser.concurrency!) reject('user', 'concurrency');
      // Keep the only retained user IDs bounded by the global rolling window.
      let count = 0;
      for (const call of calls)
        if (call.user === user && ++count >= limit.perUser.perMinute!) reject('user', 'per_minute');
    }
    if (active >= limit.concurrency) reject('runtime', 'concurrency');
    if (calls.length >= limit.perMinute) reject('runtime', 'per_minute');
    calls.push({ at: now, user });
    if (user) running.set(user, (running.get(user) ?? 0) + 1);
    active++;
    try { return await work(); } finally {
      active--;
      if (user) {
        const left = running.get(user)! - 1;
        if (left) running.set(user, left);
        else running.delete(user);
      }
    }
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
