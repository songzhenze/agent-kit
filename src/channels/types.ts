import type { Actor, Awaitable, Task } from '../types.js';

export type Address = { user: string; group?: string };
export type ChannelEvent = Address & { id: string } & (
  | { kind: 'text'; text: string }
  | { kind: 'decision'; card: string; approve: boolean }
);

export type Delivery =
  | (Address & { kind: 'text'; text: string })
  | { kind: 'review'; user: string; card: string; snapshot: string; task: string; revision: number }
  | { kind: 'notice'; status: Task['status'] };

export type Route = (request: {
  text: string; actor: Actor; session?: unknown; eventKey?: string; memoryScope?: string;
}) => Awaitable<
  ({ reply: string } | { agent: string; input: unknown; sessionId?: string }) & { session?: unknown }
>;

export type Ticket = {
  card: string; task: string; revision: number;
  reviewer: string; reviewerId: string; origin: Address; owner: string;
};

export type Entry = {
  event: ChannelEvent;
  actorId: string;
  task?: string;
  ticket?: Ticket;
  pending?: Delivery[];
};
