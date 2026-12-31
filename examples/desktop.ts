import assert from 'node:assert/strict';
import { z } from 'zod';
import {
  createDesktopTransfer, createRuntime, fakeModel, type DesktopDriver, type DesktopState, type Model,
} from '../src/index.js';

const actor = { id: 'operator', roles: ['read-orders'] };
const reviewer = { id: 'reviewer', roles: ['review-drafts'] };

export function orderTransfer(driver: DesktopDriver, pids?: { source: number; target: number }) {
  return createDesktopTransfer({
    id: 'order-draft', version: '1', driver,
    source: { app: 'KitOrder', title: 'Order', record: 'Order', fields: ['ETA', 'ATA'], pid: pids?.source },
    target: { app: 'KitDraft', title: 'Draft', record: 'Order', field: 'Date', pid: pids?.target },
    authorize: who => who.roles.includes('read-orders'),
    authorizeRecord: (_, record) => record === 'DEMO-1024',
    review: who => who.roles.includes('review-drafts'),
    validate: (change, input) => change.from === (input.goal === '填写预计到港日期' ? 'ETA' :
      input.goal === '填写实际到港日期' ? 'ATA' : null) && z.iso.date().safeParse(change.after).success,
  });
}

// A deterministic model for tests and offline demos. Only the projected fields reach it.
export const offline = fakeModel(({ input }) => {
  const { input: task, source: { choices, ...proposal } } = z.object({
    input: z.object({ goal: z.string() }),
    source: z.looseObject({ choices: z.record(z.string(), z.string()) }),
  }).parse(input);
  const from = task.goal.includes('预计') ? 'ETA' : 'ATA';
  return { ...proposal, from, after: choices[from] };
});

export async function demonstrate(driver: DesktopDriver, model: Model, signal: AbortSignal,
  pids?: { source: number; target: number }) {
  const app = createRuntime({ project: 'shipping', model, limits: { approvalTtlMs: 60_000, concurrency: 1 } });
  try {
    const agent = orderTransfer(driver, pids);
    app.register(agent);
    const task = await app.start(agent.id, { record: 'DEMO-1024', goal: '填写预计到港日期' },
      { actor, requestKey: 'fixture-1', signal });
    assert.equal(task.status, 'waiting', task.error);
    console.log('待核对', task.result);
    // The test reviewer is valid only for our disposable fixture, never for a customer application.
    const change = agent.output.parse(task.result);
    assert.equal(change.before, 'pending');
    assert.equal(change.after, '2027-01-16');
    const done = await app.decide(task.id, { actor: reviewer, revision: task.revision, approve: true, signal });
    assert.equal(done.status, 'succeeded', done.error);
    console.log('已回读草稿，未提交业务系统', done.receipt, '模型调用', done.metrics?.calls);
  } finally { await app.close(); }
}

if (import.meta.main) {
  console.log('离线模拟，未访问本机应用');
  const state = { Order: 'DEMO-1024', Date: 'pending' };
  const driver: DesktopDriver = {
    async read(view): Promise<DesktopState> {
      return { instance: view.app, values: view.app === 'KitOrder'
        ? { Order: state.Order, ETA: '2027-01-16', ATA: '2027-01-17' } : { ...state } };
    },
    async replace(_view, expected, _field, value) {
      assert.deepEqual(expected.values, state);
      state.Date = value;
    },
  };
  await demonstrate(driver, offline, new AbortController().signal);
  assert.equal(state.Date, '2027-01-16');
}
