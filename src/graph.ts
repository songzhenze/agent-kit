import { Annotation, Command, END, START, StateGraph, interrupt, isInterrupted } from '@langchain/langgraph';
import type { BaseCheckpointSaver } from '@langchain/langgraph-checkpoint';
import { z } from 'zod';
import { KitError } from './types.js';

// Keep raw inputs, source data, credentials and functions out of checkpoint state.
// Only an already validated proposal can reach the review node.
const State = Annotation.Root({
  proposal: Annotation<unknown>(),
  decision: Annotation<boolean>(),
});

type Steps = {
  read: () => Promise<void>;
  generate: () => Promise<unknown>;
};

function compile(saver: BaseCheckpointSaver, steps?: Steps) {
  return new StateGraph(State)
    .addNode('read', async () => {
      if (!steps) throw new KitError('CONFLICT');
      await steps.read();
      return {};
    })
    .addNode('generate', async () => {
      if (!steps) throw new KitError('CONFLICT');
      return { proposal: await steps.generate() };
    })
    .addNode('review', ({ proposal }) => ({
      decision: interrupt(proposal, { responseSchema: z.boolean() }),
    }))
    .addEdge(START, 'read')
    .addEdge('read', 'generate')
    .addEdge('generate', 'review')
    .addEdge('review', END)
    .compile({ checkpointer: saver });
}

const config = (thread_id: string, signal: AbortSignal) =>
  ({ configurable: { thread_id }, durability: 'sync' as const, signal, recursionLimit: 8 });

export async function prepare(saver: BaseCheckpointSaver, id: string, steps: Steps, signal: AbortSignal) {
  const result = await compile(saver, steps).invoke({}, config(id, signal));
  if (!isInterrupted(result) || result.__interrupt__.length !== 1) throw new KitError('INTERNAL_ERROR');
  return result.proposal;
}

export async function resume(saver: BaseCheckpointSaver, id: string, approve: boolean, signal: AbortSignal) {
  const graph = compile(saver);
  const settings = config(id, signal);
  const state = await graph.getState(settings);
  if (state.next.length !== 1 || state.next[0] !== 'review') throw new KitError('CONFLICT');
  const result = await graph.invoke(new Command({ resume: approve }), settings);
  if (result.decision !== approve || isInterrupted(result)) throw new KitError('CONFLICT');
  return result.proposal;
}
