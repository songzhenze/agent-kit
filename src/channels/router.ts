import { createHash, randomUUID } from 'node:crypto';
import type { HttpRuntime } from '../http.js';
import { KitError, type Actor, type Awaitable, type Task } from '../types.js';
import type { ChannelStore } from './store.js';
import type { Address, ChannelEvent, Delivery, Entry, Route, Ticket } from './types.js';

export interface ChannelOptions {
  project: string;
  channel: string;
  account: string;
  runtime: Pick<HttpRuntime, 'start' | 'get' | 'decide'>;
  store: ChannelStore;
  identify(user: string): Awaitable<Actor | undefined>;
  reviewer?: string;
  route: Route;
  send(output: Delivery): Promise<void>;
  notify?: boolean;
  allowGroup?(group: string): boolean;
  now?: () => number;
  sessionTtlMs?: number;
  onFailure?(failure: { key: string; attempts: number; stopped: boolean }): void;
}

const digest = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const states: Record<Task['status'], string> = {
  running: '处理中', waiting: '等待审核', resuming: '审核处理中', executing: '执行中',
  succeeded: '已完成', rejected: '已拒绝', expired: '已过期', cancelled: '已取消',
  uncertain: '结果待核对，请先查下游回执，勿重新提交', failed: '处理失败',
};
const status = (task: Task) => '任务 ' + task.id + ' ' + states[task.status];
const reply = ({ user, group }: Address, text: string): Delivery => ({ kind: 'text', user, group, text });

export function createChannelRouter(options: ChannelOptions) {
  const { runtime, store, identify, reviewer, now = Date.now, sessionTtlMs = 1_800_000 } = options;
  if (!options.project || !options.channel || !options.account || !Number.isSafeInteger(sessionTtlMs) || sessionTtlMs < 1)
    throw new KitError('INVALID_CONFIG');
  const scope = digest(options.project, options.channel, options.account);
  const key = (id: string) => digest(scope, id);
  const allowed = (group?: string) => !group || options.allowGroup?.(group) === true;
  const notices = (task: Task): Delivery[] => options.notify ? [{ kind: 'notice', status: task.status }] : [];

  async function enqueue(event: ChannelEvent) {
    if (!event.id || !event.user || !allowed(event.group) || (event.kind === 'decision' && event.group)) return false;
    const actor = await identify(event.user);
    if (!actor) return false;
    const thread = digest(scope, event.user, actor.id, event.group, event.kind);
    return store.add(scope, key(event.id), thread, now(), { event, actorId: actor.id });
  }

  async function review(entry: Entry, task: Task, origin: Address): Promise<Delivery[]> {
    const who = reviewer && await identify(reviewer);
    if (!reviewer || !who || who.id === task.owner) return [reply(origin, status(task) + '，请联系管理员配置审核人')];
    const visible = await runtime.get(task.id, who);
    if (visible.status !== 'waiting') return [reply(origin, status(visible))];
    const card = randomUUID().replaceAll('-', '');
    const snapshot = display(task);
    entry.ticket = { card, task: task.id, revision: task.revision, reviewer, reviewerId: who.id, origin, owner: entry.actorId };
    return [reply(origin, status(task)), { kind: 'review', user: reviewer, card, snapshot,
      task: task.id, revision: task.revision }, ...notices(task)];
  }

  async function decide(entry: Entry, event: ChannelEvent & { kind: 'decision' }, actor: Actor): Promise<Delivery[]> {
    const ticket = await store.ticket(scope, event.card);
    if (!ticket || event.user !== reviewer || ticket.reviewer !== reviewer || actor.id !== ticket.reviewerId ||
        event.group || typeof event.approve !== 'boolean') return [];
    entry.task = ticket.task;
    let task = await runtime.get(ticket.task, actor);
    if (task.status === 'waiting' && task.revision === ticket.revision) {
      task = await runtime.decide(ticket.task, { actor, approve: event.approve, revision: ticket.revision });
    } else {
      return [reply(event, status(task) + '，此卡片已失效')];
    }
    const owner = await identify(ticket.origin.user);
    const result = [reply(event, status(task))];
    if (owner?.id === ticket.owner && allowed(ticket.origin.group)) result.push(reply(ticket.origin, status(task)));
    return [...result, ...notices(task)];
  }

  type Row = NonNullable<Awaited<ReturnType<ChannelStore['claim']>>>;
  function display(task: Task) {
    return JSON.stringify(task.citations ? { result: task.result, citations: task.citations } : task.result, null, 2);
  }

  async function prepare(row: Row, actor: Actor) {
    const { event } = row.data;
    if (event.kind === 'decision') return { pending: await decide(row.data, event, actor) };
    const { user, group, text } = event;
    const origin = { user, group };
    const route = await options.route({ text, actor, session: await store.session(row, sessionTtlMs),
      eventKey: row.key, memoryScope: row.thread });
    const session = JSON.stringify(route.session ?? null);
    if (!session || Buffer.byteLength(session) > 16_384) throw new KitError('INVALID_INPUT');
    if ('reply' in route) return { session, pending: [reply(origin, route.reply)] };
    const task = await runtime.start(route.agent, route.input, {
      actor, requestKey: 'msg:' + row.key, memoryScope: row.thread, sessionId: route.sessionId,
    });
    row.data.task = task.id;
    if (task.status === 'waiting') return { session, pending: await review(row.data, task, origin) };
    if (task.error === 'BUDGET_EXCEEDED')
      return { pending: [reply(origin, '本次请求已达用量限制，请稍后再试或联系管理员。')] };
    if (task.error === 'NO_EVIDENCE') return { session, pending: [reply(origin, '没有找到可引用的资料，请补充关键词。')] };
    const result = task.status === 'succeeded' ? display(task) : status(task);
    // The requester's document permissions do not authorize every group member.
    if (group && task.citations) return { session, pending: [reply({ user }, result), ...notices(task)] };
    return { session, pending: [reply(origin, result), ...notices(task)] };
  }

  async function currentTicket(ticket: Ticket) {
    const who = reviewer && await identify(reviewer);
    if (!who || who.id !== ticket.reviewerId || reviewer !== ticket.reviewer) return false;
    const task = await runtime.get(ticket.task, who);
    return task.status === 'waiting' && task.revision === ticket.revision;
  }

  // A delayed delivery must still be visible to its actual recipient. A group
  // reply can fail independently of the private approval request.
  async function deliver(entry: Entry, output: Delivery) {
    try {
      if (output.kind === 'review' && (!entry.ticket || !await currentTicket(entry.ticket))) return;
      if (output.kind === 'text' && entry.task) {
        const recipient = await identify(output.user);
        if (!recipient || !allowed(output.group)) return;
        const task = await runtime.get(entry.task, recipient);
        if (output.user !== entry.event.user && recipient.id !== task.owner) return;
        if (entry.ticket && task.status !== 'waiting') output = reply(output, status(task));
      }
    } catch (error) {
      if (error instanceof KitError && error.code === 'FORBIDDEN') return;
      throw error;
    }
    await options.send(output);
  }

  async function work(row: Row) {
    const { event, actorId } = row.data;
    const actor = await identify(event.user);
    if (!actor || actor.id !== actorId || !allowed(event.group)) return store.save(row, 'done', 0);
    if (!row.data.pending) {
      let prepared;
      try { prepared = await prepare(row, actor); }
      catch (error) {
        if (!(error instanceof KitError) || ['BUSY', 'INTERNAL_ERROR'].includes(error.code)) throw error;
        prepared = error.code === 'USER_LIMIT'
          ? { pending: [reply(event, '请求较多，请稍后再试。')] }
          : { session: 'null', pending: [reply(event, '未处理该请求（' + error.code + '）')] };
      }
      row.data.pending = prepared.pending;
      row.attempts = 0;
      // A denied request has no new context. An explicit /reset still stores JSON null.
      await store.save(row, 'send', now() + 120_000, prepared.session);
    }
    const pending = row.data.pending;
    for (const output of [...pending]) {
      try { await deliver(row.data, output); }
      catch { continue; }
      pending.splice(pending.indexOf(output), 1);
      await store.save(row, 'send', now() + 120_000);
    }
    if (pending.length) throw new KitError('TOOL_ERROR');
    await store.save(row, 'done', 0);
  }

  async function processBatch(keepGoing: () => boolean) {
    for (let i = 0; i < 50 && keepGoing(); i++) {
      const row = await store.claim(scope, now());
      if (!row) break;
      try { await work(row); }
      catch {
        const stopped = ++row.attempts >= 3;
        await store.save(row, stopped ? 'failed' : row.data.pending ? 'send' : 'work',
          now() + 1000 * 2 ** (row.attempts - 1));
        options.onFailure?.({ key: row.key, attempts: row.attempts, stopped });
      }
    }
  }

  let active: Promise<void> | undefined;
  function drain(keepGoing = () => true) {
    return active ??= processBatch(keepGoing).finally(() => { active = undefined; });
  }
  return { enqueue, drain, retry: (id: string) => store.retry(scope, key(id)),
    retryKey: (eventKey: string) => store.retry(scope, eventKey) };
}
