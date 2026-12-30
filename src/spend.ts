import { prices, type Limits } from './limits.js';
import { InvalidModelReply } from './model.js';
import {
  KitError, type ModelReply, type ProtectionDetail, type Usage,
} from './types.js';

// Only one aggregate per project and calendar day. No task or user data.
export const spendSchema = `
  CREATE TABLE IF NOT EXISTS agent_kit_spend (
    project TEXT NOT NULL, day TEXT NOT NULL, amount BIGINT NOT NULL,
    PRIMARY KEY (project, day)
  );
`;

type Query = (sql: string, values: string[]) => Promise<Record<string, unknown>[]>;

export function spendRepository(query: Query) {
  return {
    async total(project: string, day: string) {
      const [row] = await query('SELECT CAST(amount AS TEXT) AS total FROM agent_kit_spend WHERE project=$1 AND day=$2',
        [project, day]);
      return row ? BigInt(String(row.total)) : 0n;
    },
    async add(project: string, day: string, amount: bigint) {
      const [row] = await query(`INSERT INTO agent_kit_spend(project,day,amount) VALUES ($1,$2,$3)
        ON CONFLICT(project,day) DO UPDATE SET amount=agent_kit_spend.amount+excluded.amount
        RETURNING CAST(amount AS TEXT) AS total`, [project, day, String(amount)]);
      return BigInt(String(row!.total));
    },
  };
}
export type SpendStore = ReturnType<typeof spendRepository>;
export type DailyBudget = ReturnType<typeof dailyBudget>;
type Notification = Extract<ProtectionDetail, { day: string }>;

// Charge each reported call exactly once, including a reply later rejected by
// task validation. No reservation: calls already in flight may exceed the cap.
export function dailyBudget(project: string, cost: Limits['cost'], store: SpendStore | undefined,
  now: () => number, report: (event: Notification) => void) {
  if (!cost?.maxDailyCost) return;
  if (!store) throw new KitError('INVALID_CONFIG');
  const ledger = store;
  const limit = cost.maxDailyCost;
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone: cost.timeZone ?? 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit' });
  const rate = prices({ ...cost, maxCost: limit });
  // Store integer billionths. Round up once per call, never round a small charge to zero.
  const denominator = 10n ** BigInt(rate.scale);
  const units = (amount: bigint) => (amount * 1_000_000_000n + denominator - 1n) / denominator;
  const cap = units(rate.cap);
  const warning = (cap * BigInt(cost.warnPercent ?? 80) + 99n) / 100n;
  const display = (n: bigint) => Number(n) / 1e9;
  async function account<T>(day: string, operation: () => Promise<T>) {
    try { return await operation(); }
    catch {
      report({ kind: 'accounting_error', day });
      throw new KitError('INTERNAL_ERROR');
    }
  }

  async function settle(day: string, charge: Usage | undefined) {
    if (!charge || ![charge.inputTokens, charge.outputTokens].every(n => Number.isSafeInteger(n) && n >= 0)) {
      report({ kind: 'usage_missing', day });
      throw new KitError(charge ? 'INVALID_OUTPUT' : 'BUDGET_EXCEEDED');
    }
    const amount = units(rate.input * BigInt(charge.inputTokens) + rate.output * BigInt(charge.outputTokens));
    if (amount > 0n) {
      const total = await account(day, () => ledger.add(project, day, amount));
      const previous = total - amount;
      if (previous < cap && total >= cap)
        report({ kind: 'daily_limit', day, spent: display(total), limit });
      else if (previous < warning && total >= warning)
        report({ kind: 'daily_warning', day, spent: display(total), limit });
    }
  }

  async function bill<T>(signal: AbortSignal, send: () => Promise<T>, usage: (result: T) => Usage | undefined) {
    signal.throwIfAborted();
    const day = date.format(now());
    const spent = await account(day, () => ledger.total(project, day));
    if (spent >= cap) {
      report({ kind: 'daily_blocked', day, spent: display(spent), limit });
      throw new KitError('BUDGET_EXCEEDED');
    }
    signal.throwIfAborted();
    let result: T;
    try { result = await send(); }
    catch (error) {
      if (error instanceof InvalidModelReply) {
        if (error.usage) await settle(day, error.usage);
        else report({ kind: 'usage_missing', day });
      }
      throw error;
    }
    await settle(day, usage(result));
    return result;
  }

  const inputOnly = ({ inputTokens }: { inputTokens?: number }) =>
    inputTokens === undefined ? undefined : { inputTokens, outputTokens: 0 };
  return {
    chat(signal: AbortSignal, send: () => Promise<ModelReply>) {
      return bill(signal, send, reply => reply.usage);
    },
    input<T extends { inputTokens?: number }>(signal: AbortSignal, send: () => Promise<T>) {
      return bill<T>(signal, send, inputOnly);
    },
  };
}
