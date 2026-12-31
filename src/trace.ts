import { KitError, type Awaitable, type Code, type TraceSpan } from './types.js';

type Step = Pick<TraceSpan, 'stage' | 'tool' | 'attempt' | 'count' | 'phase' | 'role' | 'subtask'>;

// The task ID is the trace ID. Only allowlisted metadata survives the request.
export function tracer(previous: TraceSpan[] = []) {
  const spans = previous.slice();
  let active: ((code: Code) => void) | undefined;
  async function run<T>(step: Step, signal: AbortSignal, work: () => Awaitable<T>): Promise<T> {
    signal.throwIfAborted();
    const startedAt = Date.now(), start = performance.now();
    let done = false;
    function finish(error?: Code) {
      if (done) return;
      done = true;
      active = undefined;
      signal.removeEventListener('abort', abort);
      spans.push({ ...step, seq: spans.length + 1, startedAt,
        durationMs: Math.round((performance.now() - start) * 100) / 100,
        status: error ? 'error' : 'ok', ...(error && { error }) });
    }
    const abort = () => finish(signal.reason?.code === 'TIMEOUT' ? 'TIMEOUT' : 'CANCELLED');
    active = finish;
    signal.addEventListener('abort', abort, { once: true });
    try {
      const result = await work();
      signal.throwIfAborted();
      finish();
      return result;
    } catch (error) {
      finish(error instanceof KitError ? error.code : step.stage === 'tool' ? 'TOOL_ERROR' :
        step.stage === 'model' ? 'MODEL_ERROR' : 'INTERNAL_ERROR');
      throw error;
    }
  }
  return {
    run,
    snapshot: () => spans.slice(),
    cancel() { active?.('CANCELLED'); return spans.slice(); },
  };
}
export type Tracer = ReturnType<typeof tracer>;
