import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { prepare, resume } from './graph.js';
import { bounded, gate, limits, metering, type Limits } from './limits.js';
import { assertPrivateTracing } from './model.js';
import { memoryStore, type Storage } from './storage.js';
import { KitError, type Actor, type Code, type Definition, type Model, type Status, type Task } from './types.js';

type Spec = Definition<unknown, unknown, unknown>;
type Event = Pick<Task, 'project' | 'agent' | 'version' | 'id' | 'status' | 'usage' | 'metrics' | 'error' | 'updatedAt'>;
type Options = {
  project: string;
  model: Model;
  storage?: Storage;
  limits?: Partial<Limits>;
  onEvent?: (event: Event) => void;
  now?: () => number;
};

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/);
const identity = z.object({ id, roles: z.array(id).max(32) });

function principal(actor: Actor): Actor {
  const parsed = identity.safeParse(actor);
  if (!parsed.success) throw new KitError('FORBIDDEN');
  return Object.freeze({ id: parsed.data.id, roles: Object.freeze(parsed.data.roles) });
}

function json(value: unknown, code: Code, maxBytes = 65_536): unknown {
  try {
    const text = JSON.stringify(value);
    if (!text || Buffer.byteLength(text) > maxBytes) throw new KitError(code);
    const copy: unknown = JSON.parse(text);
    if (!isDeepStrictEqual(copy, value)) throw new KitError(code);
    return copy;
  } catch { throw new KitError(code); }
}

function fingerprint(value: unknown): string {
  const canonical = JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map((key) => [key, v[key]])) : v);
  return createHash('sha256').update(canonical).digest('hex');
}

function parse(schema: z.ZodType, value: unknown, code: Code, maxBytes?: number) {
  try { return json(schema.parse(value), code, maxBytes); }
  catch { throw new KitError(code); }
}

function failure(error: unknown): Code {
  return error instanceof KitError ? error.code : 'INTERNAL_ERROR';
}

export function defineAgent<I, O, R = undefined>(spec: Definition<I, O, R>): Definition<I, O, R> {
  return spec;
}

export function createRuntime(options: Options) {
  const { project, model, now = Date.now } = options;
  if (!id.safeParse(project).success || typeof model?.generate !== 'function') throw new KitError('INVALID_CONFIG');
  assertPrivateTracing();
  const limit = limits(options.limits);
  const enter = gate(limit);
  const { ledger, saver, close } = options.storage ?? memoryStore();
  const agents = new Map<string, Spec>();
  const active = new Map<string, AbortController>();
  const thread = (task: Task) => project + '/' + task.id;
  const key = (name: string, version: string) => JSON.stringify([name, version]);
  const current = new Map<string, Spec>();

  function register<I, O, R = undefined>(spec: Definition<I, O, R>) {
    const { id: name, version, action, reader } = spec;
    if (![name, version, ...(action ? [action.name] : []), ...(reader ? [reader.name] : [])]
      .every((v) => id.safeParse(v).success) || !spec.system.trim() || typeof spec.authorize !== 'function' ||
      agents.has(key(name, version)) || (action && [action.authorize, action.execute, action.current]
        .some((fn) => typeof fn !== 'function'))) throw new KitError('INVALID_CONFIG');
    const entry: Spec = Object.freeze({
      ...spec, reader: reader && Object.freeze({ ...reader }), action: action && Object.freeze({ ...action }),
    });
    agents.set(key(name, version), entry);
    current.set(name, entry);
  }

  function emit(task: Task) {
    const { project, agent, version, id, updatedAt, status, usage, metrics, error } = task;
    try {
      const data = structuredClone({ project, agent, version, id, updatedAt, status, usage, metrics, error });
      void Promise.resolve(options.onEvent?.(data)).catch(() => {});
    } catch { /* A broken analytics sink must not trigger an action retry. */ }
  }

  async function transition(task: Task, status: Status, fields: Partial<Task> = {}): Promise<Task> {
    const next = { ...task, ...fields, status, revision: task.revision + 1, updatedAt: now() };
    if (!await ledger.replace(next, task.revision)) throw new KitError('CONFLICT');
    emit(next);
    return next;
  }

  function definition(task: Task) {
    const spec = agents.get(key(task.agent, task.version));
    if (!spec || spec.action?.name !== task.action) throw new KitError('VERSION_CHANGED');
    return spec;
  }

  function visible(task: Task, actor: Actor) {
    const spec = definition(task);
    return (task.owner === actor.id && spec.authorize(actor) === true) || spec.action?.authorize(actor) === true;
  }

  async function get(taskId: string, actor: Actor): Promise<Task> {
    const who = principal(actor);
    const task = await ledger.get(project, taskId);
    if (!task) throw new KitError('NOT_FOUND');
    if (!visible(task, who)) throw new KitError('FORBIDDEN');
    if (task.status === 'waiting' && now() >= task.expiresAt!)
      return transition(task, 'expired', { error: 'EXPIRED' });
    return task;
  }

  async function start(name: string, value: unknown,
    opts: { actor: Actor; requestKey: string; signal?: AbortSignal }): Promise<Task> {
    const actor = principal(opts.actor);
    const registered = current.get(name);
    if (!registered) throw new KitError('NOT_FOUND');
    const spec = registered;
    if (spec.authorize(actor) !== true) throw new KitError('FORBIDDEN');
    if (!id.safeParse(opts.requestKey).success) throw new KitError('INVALID_INPUT');
    const input = parse(spec.input, value, 'INVALID_INPUT', limit.maxInputBytes);
    const hash = fingerprint(input);
    const runId = randomUUID();
    const createdAt = now();
    return enter(async () => {
      const task = await ledger.create({
        id: runId, agent: name, version: spec.version, project, requestKey: opts.requestKey,
        owner: actor.id, fingerprint: hash, model: model.name, action: spec.action?.name,
        status: 'running', revision: 0, createdAt, updatedAt: createdAt,
      });
      if (task.id !== runId) {
        if (task.fingerprint !== hash || task.owner !== actor.id || task.agent !== name) throw new KitError('CONFLICT');
        return get(task.id, actor);
      }
      emit(task);
      const meter = metering(limit);
      const controller = new AbortController();
      active.set(task.id, controller);
      const external = opts.signal ? AbortSignal.any([opts.signal, controller.signal]) : controller.signal;
      try {
        const result = await bounded(limit.timeoutMs, external, async (signal) => {
          assertPrivateTracing();
          let source: unknown;
          async function read() {
            if (!spec.reader) return;
            const reader = spec.reader;
            for (let attempt = 0; ; attempt++) {
              signal.throwIfAborted();
              meter.charge('read');
              try {
                const raw = await reader.read(structuredClone(input), { actor, runId, project, signal });
                source = parse(reader.output, raw, 'TOOL_ERROR', limit.maxInputBytes);
                return;
              } catch (error) {
                if (!(error instanceof KitError && error.code === 'BUSY') || attempt >= limit.readRetries)
                  throw new KitError('TOOL_ERROR');
                await sleep(50 * 2 ** attempt, undefined, { signal });
              }
            }
          }
          async function generate() {
            signal.throwIfAborted();
            const payload = spec.reader ? { input, source } : input;
            const safe = json(payload, 'BUDGET_EXCEEDED', limit.maxInputBytes);
            const maxTokens = meter.outputLimit();
            meter.charge('model');
            const reply = await model.generate({
              system: spec.system, input: safe, schema: spec.output,
              signal, maxTokens,
            });
            signal.throwIfAborted();
            meter.record(reply.usage);
            const output = parse(spec.output, reply.value, 'INVALID_OUTPUT');
            if (spec.validate && spec.validate(structuredClone(output), input, source) !== true)
              throw new KitError('INVALID_OUTPUT');
            return output;
          }
          if (spec.action) return prepare(saver, thread(task), { read, generate }, signal);
          await read();
          return generate();
        });
        if (spec.action) {
          meter.charge('review');
          meter.requireStep(); // Approving this proposal must still be possible.
          return await transition(task, 'waiting', { result, expiresAt: now() + limit.approvalTtlMs, ...meter.snapshot() });
        }
        return await transition(task, 'succeeded', { result, ...meter.snapshot() });
      } catch (error) {
        const code = failure(error);
        const stored = await ledger.get(project, task.id);
        if (stored?.status === 'cancelled') return stored;
        return transition(task, code === 'CANCELLED' ? 'cancelled' : 'failed', { error: code, ...meter.snapshot() });
      } finally {
        active.delete(task.id);
      }
    });
  }

  async function decide(taskId: string,
    opts: { actor: Actor; approve: boolean; revision: number; signal?: AbortSignal }): Promise<Task> {
    const actor = principal(opts.actor);
    if (typeof opts.approve !== 'boolean' || !Number.isSafeInteger(opts.revision)) throw new KitError('INVALID_INPUT');
    const { approve, revision } = opts;
    const pending = await get(taskId, actor);
    const spec = definition(pending);
    const action = spec.action;
    if (action?.authorize(actor) !== true) throw new KitError('FORBIDDEN');
    if (pending.status === 'expired') throw new KitError('EXPIRED');
    if (pending.status !== 'waiting' || pending.revision !== revision) throw new KitError('CONFLICT');
    return enter(async () => {
      assertPrivateTracing();
      const meter = metering(limit, pending.metrics);
      const claimed = await transition(pending, 'resuming', { reviewer: actor.id, approved: approve, decidedAt: now() });
      try {
        if (approve) meter.charge('write'); // Re-check the budget after an upgrade.
        await bounded(limit.timeoutMs, opts.signal, async (signal) => {
          const payload = await resume(saver, thread(claimed), approve, signal);
          if (!isDeepStrictEqual(payload, claimed.result)) throw new KitError('STALE_ACTION');
          if (!approve) return;
          const parsed = parse(spec.output, payload, 'STALE_ACTION');
          if (!isDeepStrictEqual(payload, parsed)) throw new KitError('STALE_ACTION');
          if (action.authorize(actor) !== true) throw new KitError('FORBIDDEN');
        });
      } catch (error) {
        return transition(claimed, 'failed', { error: failure(error), ...meter.snapshot() });
      }
      if (!approve) return transition(claimed, 'rejected', meter.snapshot());
      if (now() >= pending.expiresAt!) return transition(claimed, 'expired', { error: 'EXPIRED' });
      if (opts.signal?.aborted) return transition(claimed, 'cancelled', { error: 'CANCELLED' });

      // Claim before touching a downstream system. Never automatically replay a write,
      // even if the database or worker dies before the receipt has been persisted.
      const executing = await transition(claimed, 'executing', meter.snapshot());
      // Check the live record only after the claim is durable. The connector must
      // enforce the same precondition atomically in the downstream transaction.
      let attempted = false;
      try {
        const receipt = await bounded(limit.timeoutMs, opts.signal, async (signal) => {
          const verify = () => {
            signal.throwIfAborted();
            if (now() >= pending.expiresAt!) throw new KitError('EXPIRED');
            if (action.authorize(actor) !== true) throw new KitError('FORBIDDEN');
          };
          verify();
          const context = { project, actor, runId: taskId, signal };
          if (await action.current(structuredClone(executing.result), context) !== true)
            throw new KitError('STALE_ACTION');
          verify(); // A slow read can outlive the approval or timeout.
          attempted = true;
          return action.execute(structuredClone(executing.result), {
            project, actor, runId: taskId, idempotencyKey: thread(executing), signal,
          });
        });
        if (receipt == null) throw new KitError('UNCERTAIN');
        return await transition(executing, 'succeeded', {
          receipt: json(receipt, 'INVALID_OUTPUT'), ...meter.snapshot(),
        });
      } catch (error) {
        if (!attempted) {
          const code = failure(error);
          const status = code === 'EXPIRED' ? 'expired' : code === 'CANCELLED' ? 'cancelled' : 'failed';
          return transition(executing, status, { error: code, ...meter.snapshot() });
        }
        return transition(executing, 'uncertain', { error: 'UNCERTAIN', ...meter.snapshot() });
      }
    });
  }

  async function cancel(taskId: string, actor: Actor) {
    const task = await get(taskId, actor);
    if (!['running', 'waiting'].includes(task.status)) throw new KitError('CONFLICT');
    const cancelled = await transition(task, 'cancelled', { error: 'CANCELLED' });
    active.get(taskId)?.abort();
    return cancelled;
  }

  // Use only after the original worker has stopped. No connectors are called here.
  async function recover(taskId: string, actor: Actor) {
    const task = await get(taskId, actor);
    if (definition(task).action?.authorize(principal(actor)) !== true) throw new KitError('FORBIDDEN');
    if (task.status === 'executing') return transition(task, 'uncertain', { error: 'UNCERTAIN' });
    if (task.status === 'running' || task.status === 'resuming')
      return transition(task, 'failed', { error: 'INTERNAL_ERROR' });
    return task;
  }

  // Trusted SDK only. The caller verifies the downstream record independently.
  // A decision records evidence for a terminal state, never a command to re-execute.
  async function reconcile(taskId: string,
    opts: { actor: Actor; revision: number; applied: boolean; evidenceId: string }) {
    const actor = principal(opts.actor);
    const { revision, applied, evidenceId } = opts;
    if (typeof applied !== 'boolean' || !Number.isSafeInteger(revision) || !id.safeParse(evidenceId).success)
      throw new KitError('INVALID_INPUT');
    const task = await get(taskId, actor);
    if (definition(task).action?.authorize(actor) !== true) throw new KitError('FORBIDDEN');
    if (task.status !== 'uncertain' || task.revision !== revision) throw new KitError('CONFLICT');
    return transition(task, applied ? 'succeeded' : 'failed', {
      reconciliation: { by: actor.id, at: now(), applied, evidenceId },
      error: applied ? undefined : 'NOT_APPLIED',
    });
  }

  return { register, start, get, decide, cancel, recover, reconcile, close };
}
