import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { checkPlanning, generation, json, parse } from './generation.js';
import { checkCollaboration, collaborativeGeneration } from './collaboration.js';
import { checkRag, knowledgeBase } from './knowledge.js';
import { agentMemory, checkMemory } from './memory.js';
import { prepare, resume } from './graph.js';
import { bounded, gate, limits, metering, type Limits } from './limits.js';
import { tracer, type Tracer } from './trace.js';
import { assertPrivateTracing } from './model.js';
import { dailyBudget, type SpendStore } from './spend.js';
import { memoryStore, type Storage } from './storage.js';
import {
  KitError, type Actor, type Citation, type Code, type Definition, type DocumentVersion, type MemoryScope,
  type Model, type ProtectionDetail, type ProtectionEvent, type Status, type Task,
} from './types.js';

type Spec = Definition<unknown, unknown, unknown>;
type Event = Pick<Task, 'project' | 'agent' | 'version' | 'id' | 'status' | 'usage' | 'metrics' | 'error' | 'updatedAt'>;
type Options = {
  project: string;
  model: Model;
  storage?: Storage;
  limits?: Partial<Limits>;
  onEvent?: (event: Event) => void;
  onProtection?: (event: ProtectionEvent) => void;
  // Optional separate aggregate ledger for processes that discard task history.
  spendStore?: SpendStore;
  now?: () => number;
};

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/);
const identity = z.object({ id, roles: z.array(id).max(32) });

function principal(actor: Actor): Actor {
  const parsed = identity.safeParse(actor);
  if (!parsed.success) throw new KitError('FORBIDDEN');
  return Object.freeze({ id: parsed.data.id, roles: Object.freeze(parsed.data.roles) });
}

function fingerprint(value: unknown): string {
  const canonical = JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map((key) => [key, v[key]])) : v);
  return createHash('sha256').update(canonical).digest('hex');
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
  function report(event: ProtectionDetail) {
    try {
      void Promise.resolve(options.onProtection?.(structuredClone({ ...event, project, at: now() }))).catch(() => {});
    } catch { /* An unavailable log sink must never change the task outcome. */ }
  }
  const enter = gate(limit, report);
  const { ledger, saver, close } = options.storage ?? memoryStore();
  const budget = dailyBudget(project, limit.cost, options.spendStore ?? ledger.spend, now, report);
  const agents = new Map<string, Spec>();
  const active = new Map<string, { controller: AbortController; trace: Tracer }>();
  const thread = (task: Task) => project + '/' + task.id;
  const key = (name: string, version: string) => JSON.stringify([name, version]);
  const current = new Map<string, Spec>();

  function resolve(name: string, actor: Actor) {
    const spec = current.get(name);
    if (!spec) throw new KitError('NOT_FOUND');
    if (spec.authorize(actor) !== true) throw new KitError('FORBIDDEN');
    return spec;
  }

  const library = knowledgeBase(project, ledger.knowledge, limit, (name, who) => {
    const actor = principal(who);
    const spec = current.get(name);
    if (!spec) throw new KitError('NOT_FOUND');
    return { actor, spec };
  }, budget);
  const memory = agentMemory(project, ledger.memory, now, (name, who) => {
    const actor = principal(who);
    return { spec: resolve(name, actor), actor };
  }, spec => library.open(spec).versions());

  function register<I, O, R = undefined>(spec: Definition<I, O, R>) {
    const { id: name, version, action, reader } = spec;
    if (![name, version, ...(action ? [action.name] : []), ...(reader ? [reader.name] : [])]
      .every((v) => id.safeParse(v).success) || !spec.system.trim() || typeof spec.authorize !== 'function' ||
      agents.has(key(name, version)) || (action && [action.authorize, action.execute, action.current]
        .some((fn) => typeof fn !== 'function'))) throw new KitError('INVALID_CONFIG');
    const entry: Spec = Object.freeze({
      ...spec, reader: reader && Object.freeze({ ...reader }), action: action && Object.freeze({ ...action }),
      planning: spec.planning && checkPlanning(spec.planning, action?.name),
      collaboration: spec.collaboration === undefined ? undefined : checkCollaboration(spec.collaboration, action?.name),
      memory: spec.memory && checkMemory(spec.memory, ledger.memory),
      rag: spec.rag === undefined ? undefined : checkRag(spec.rag, ledger.knowledge),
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
    if (next.error === 'BUDGET_EXCEEDED')
      report({ kind: 'task_budget', taskId: next.id, agent: next.agent, usage: next.usage });
    return next;
  }

  function definition(task: Task) {
    const spec = agents.get(key(task.agent, task.version));
    if (!spec || spec.action?.name !== task.action) throw new KitError('VERSION_CHANGED');
    return spec;
  }

  function visible(task: Task, actor: Actor) {
    const spec = definition(task);
    if (task.sources?.some(item => spec.rag?.authorizeRead(actor, item.documentId) !== true)) return false;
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

  async function evidence(taskId: string, actor: Actor) {
    const who = principal(actor);
    const task = await get(taskId, who);
    if (!task.citations?.length) return [];
    return library.open(definition(task)).evidence(task.citations, who);
  }

  async function start(name: string, value: unknown,
    opts: MemoryScope & { requestKey: string; sessionId?: string; signal?: AbortSignal }): Promise<Task> {
    const actor = principal(opts.actor);
    const spec = resolve(name, actor);
    const { memoryScope, sessionId } = opts;
    const session = spec.memory && memory.open(spec, { actor, memoryScope }, sessionId);
    if (!id.safeParse(opts.requestKey).success) throw new KitError('INVALID_INPUT');
    const input = parse(spec.input, value, 'INVALID_INPUT', limit.maxInputBytes);
    const hash = fingerprint(session ? [input, memoryScope ?? '', sessionId ?? ''] : input);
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
      const trace = tracer();
      active.set(task.id, { controller, trace });
      const external = opts.signal ? AbortSignal.any([opts.signal, controller.signal]) : controller.signal;
      const rounds: NonNullable<Task['rounds']> = [];
      const sources: DocumentVersion[] = [];
      const citations: Citation[] = [];
      const provenance = spec.rag ? { sources, citations } : {};
      const snapshot = () => ({ ...meter.snapshot(), trace: trace.snapshot(), ...(spec.planning && { rounds }) });
      try {
        const result = await bounded(limit.timeoutMs, external, async (signal) => {
          assertPrivateTracing();
          let passages;
          if (spec.rag) {
            meter.requireStep(2 + Number(!!spec.reader) + (spec.action ? 2 : 0));
            meter.charge('read');
            const query = spec.rag.query(structuredClone(input));
            passages = await library.open(spec).search(query, actor, signal, meter, trace);
            for (const { documentId, revision } of passages)
              if (!sources.some(s => s.documentId === documentId)) sources.push({ documentId, revision });
          }
          const generate = spec.collaboration ? collaborativeGeneration : generation;
          const steps = generate({
            spec, input, model, budget, limit, meter, trace, rounds, context: { actor, runId, project, signal },
            passages, references: citations,
            // History cannot introduce evidence from documents outside this retrieval.
            memory: session && await trace.run({ stage: 'recall' }, signal,
              () => session.recall(sources, { input, signal, meter, budget })),
          });
          signal.throwIfAborted();
          const output = spec.action ? await prepare(saver, thread(task), steps, signal)
            : await steps.read().then(steps.generate);
          signal.throwIfAborted();
          if (spec.rag) await trace.run({ stage: 'sources' }, signal, async () => {
            if (!await library.open(spec).current(sources)) throw new KitError('VERSION_CHANGED');
            if (spec.authorize(actor) !== true ||
                sources.some(s => spec.rag!.authorizeRead(actor, s.documentId) !== true)) throw new KitError('FORBIDDEN');
          });
          // Stage before the status CAS. History reads join the task and require succeeded.
          if (session && sessionId && (spec.memory?.summarize || spec.memory?.autoSummary))
            await trace.run({ stage: 'summarize' }, signal, () => session.summarize(runId, input, output));
          signal.throwIfAborted();
          return output;
        });
        if (spec.action) {
          meter.charge('review');
          meter.requireStep(); // Approving this proposal must still be possible.
          return await transition(task, 'waiting', { result, expiresAt: now() + limit.approvalTtlMs, ...provenance, ...snapshot() });
        }
        return await transition(task, 'succeeded', { result, ...provenance, ...snapshot() });
      } catch (error) {
        const code = failure(error);
        const stored = await ledger.get(project, task.id);
        if (stored?.status === 'cancelled') return stored;
        return transition(task, code === 'CANCELLED' ? 'cancelled' : 'failed', { error: code, ...snapshot() });
      } finally {
        active.delete(task.id);
      }
    }, actor.id);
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
      const trace = tracer(pending.trace);
      const snapshot = () => ({ ...meter.snapshot(), trace: trace.snapshot() });
      const claimed = await transition(pending, 'resuming', { reviewer: actor.id, approved: approve, decidedAt: now() });
      try {
        if (approve) meter.charge('write'); // Re-check the budget after an upgrade.
        await bounded(limit.timeoutMs, opts.signal, (signal) => trace.run({ stage: 'resume' }, signal, async () => {
          const payload = await resume(saver, thread(claimed), approve, signal);
          if (!isDeepStrictEqual(payload, claimed.result)) throw new KitError('STALE_ACTION');
          if (!approve) return;
          const parsed = parse(spec.output, payload, 'STALE_ACTION');
          if (!isDeepStrictEqual(payload, parsed)) throw new KitError('STALE_ACTION');
          if (action.authorize(actor) !== true) throw new KitError('FORBIDDEN');
        }));
      } catch (error) {
        return transition(claimed, 'failed', { error: failure(error), ...snapshot() });
      }
      if (!approve) return transition(claimed, 'rejected', snapshot());
      if (now() >= pending.expiresAt!) return transition(claimed, 'expired', { error: 'EXPIRED', ...snapshot() });
      if (opts.signal?.aborted) return transition(claimed, 'cancelled', { error: 'CANCELLED', ...snapshot() });

      // Claim before touching a downstream system. Never automatically replay a write,
      // even if the database or worker dies before the receipt has been persisted.
      const executing = await transition(claimed, 'executing', snapshot());
      // Check the live record only after the claim is durable. The connector must
      // enforce the same precondition atomically in the downstream transaction.
      let attempted = false;
      try {
        const receipt = await bounded(limit.timeoutMs, opts.signal, async (signal) => {
          const verify = () => {
            signal.throwIfAborted();
            if (now() >= pending.expiresAt!) throw new KitError('EXPIRED');
            if (action.authorize(actor) !== true ||
                executing.sources?.some(item => spec.rag?.authorizeRead(actor, item.documentId) !== true))
              throw new KitError('FORBIDDEN');
          };
          await trace.run({ stage: 'precondition', tool: action.name }, signal, async () => {
            verify();
            const context = { project, actor, runId: taskId, signal };
            if (await action.current(structuredClone(executing.result), context) !== true)
              throw new KitError('STALE_ACTION');
            if (executing.sources && !await library.open(spec).current(executing.sources))
              throw new KitError('STALE_ACTION');
          });
          return trace.run({ stage: 'execute', tool: action.name }, signal, async () => {
            verify(); // A slow read can outlive the approval or timeout.
            attempted = true;
            const value = await action.execute(structuredClone(executing.result), {
              project, actor, runId: taskId, idempotencyKey: thread(executing), signal,
            });
            if (value == null) throw new KitError('UNCERTAIN');
            return json(value, 'INVALID_OUTPUT');
          });
        });
        return await transition(executing, 'succeeded', {
          receipt, ...snapshot(),
        });
      } catch (error) {
        if (!attempted) {
          const code = failure(error);
          const status = code === 'EXPIRED' ? 'expired' : code === 'CANCELLED' ? 'cancelled' : 'failed';
          return transition(executing, status, { error: code, ...snapshot() });
        }
        return transition(executing, 'uncertain', { error: 'UNCERTAIN', ...snapshot() });
      }
    });
  }

  async function cancel(taskId: string, actor: Actor) {
    const task = await get(taskId, actor);
    if (!['running', 'waiting'].includes(task.status)) throw new KitError('CONFLICT');
    const running = active.get(taskId);
    const cancelled = await transition(task, 'cancelled', {
      error: 'CANCELLED', ...(running && { trace: running.trace.cancel() }),
    });
    running?.controller.abort();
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

  const { remember, recall, forget, pruneMemory } = memory;
  return { register, start, get, decide, cancel, recover, reconcile, remember, recall, forget, pruneMemory,
    knowledge: { ...library.knowledge, evidence }, close };
}
