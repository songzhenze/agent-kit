import { closeSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Pool } from 'pg';
import { KitError } from '../types.js';
import type { Entry, Ticket } from './types.js';

type Query = (sql: string, params: (string | number | null)[]) => Promise<Record<string, unknown>[]>;
type Row = { key: string; seq: string; thread: string; at: number; attempts: number; version: number; data: Entry };
export type ChannelStore = Awaited<ReturnType<typeof openChannelStore>>;

// The input and the remaining replies share a row. Persisting the first set of
// replies also advances the session, so a failed send never re-enters the model.
export async function openChannelStore(options: { directory?: string; databaseUrl?: string } = {}) {
  const { directory, databaseUrl } = options;
  let query: Query;
  let close = async () => {};
  try {
    if (databaseUrl) {
      const pool = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 5000 });
      pool.on('error', () => {});
      query = async (sql, values) => (await pool.query(sql, values)).rows;
      close = () => pool.end();
    } else {
      const path = directory ? join(directory, 'channels.sqlite') : ':memory:';
      if (directory) {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        closeSync(openSync(path, 'a', 0o600));
      }
      const db = new DatabaseSync(path, { timeout: 5000 });
      close = async () => db.close();
      db.exec('PRAGMA secure_delete = ON');
      query = async (sql, values) => db.prepare(sql).all(
        Object.fromEntries(values.map((value, i) => ['$' + (i + 1), value])));
    }
    await query(`CREATE TABLE IF NOT EXISTS agent_kit_messages (
      seq ${databaseUrl ? 'BIGSERIAL' : 'INTEGER'} PRIMARY KEY, scope TEXT NOT NULL,
      event_key TEXT NOT NULL, thread TEXT NOT NULL, received BIGINT NOT NULL,
      due BIGINT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 0,
      stage TEXT NOT NULL DEFAULT 'work', card TEXT, context TEXT, document TEXT NOT NULL,
      UNIQUE(scope, event_key), UNIQUE(scope, card))`, []);
    await query('CREATE INDEX IF NOT EXISTS kit_messages_due ON agent_kit_messages(scope, stage, due, seq)', []);
    await query('CREATE INDEX IF NOT EXISTS kit_messages_thread ON agent_kit_messages(thread, seq)', []);
  } catch {
    await close();
    throw new KitError('INVALID_CONFIG');
  }

  async function run(sql: string, ...values: (string | number | null)[]) {
    try { return await query(sql, values); }
    catch { throw new KitError('INTERNAL_ERROR'); }
  }
  return {
    close,
    async add(scope: string, key: string, thread: string, at: number, entry: Entry) {
      return (await run(`INSERT INTO agent_kit_messages(scope,event_key,thread,received,due,document)
        VALUES ($1,$2,$3,$4,$4,$5) ON CONFLICT(scope,event_key) DO NOTHING RETURNING seq`,
      scope, key, thread, at, JSON.stringify(entry))).length === 1;
    },
    async claim(scope: string, now: number): Promise<Row | undefined> {
      // One worker per bot. A lease covers an interrupted process. Older unprocessed
      // turns block only their own conversation, not unrelated users.
      const [row] = await run(`UPDATE agent_kit_messages SET due=$1, version=version+1
        WHERE seq=(SELECT m.seq FROM agent_kit_messages m
          WHERE m.scope=$2 AND m.stage IN ('work','send') AND m.due <= $3
          AND NOT EXISTS (SELECT 1 FROM agent_kit_messages p WHERE p.thread=m.thread
            AND p.seq<m.seq AND p.stage='work') ORDER BY m.seq LIMIT 1)
        AND due <= $3 RETURNING *`, now + 120_000, scope, now);
      if (row) return { key: String(row.event_key), seq: String(row.seq), thread: String(row.thread),
        at: Number(row.received), attempts: Number(row.attempts), version: Number(row.version),
        data: JSON.parse(String(row.document)) };
    },
    async save(row: Row, stage: 'send' | 'done' | 'failed' | 'work', due: number, session?: string) {
      const changed = await run(`UPDATE agent_kit_messages SET stage=$1, due=$2, attempts=$3,
        document=$4, card=$5, context=COALESCE($6,context), version=version+1
        WHERE seq=$7 AND version=$8 RETURNING seq`, stage, due, row.attempts,
      JSON.stringify(stage === 'done' ? { ticket: row.data.ticket } : row.data),
      row.data.ticket?.card ?? null, session ?? null, row.seq, row.version);
      if (!changed.length) throw new KitError('CONFLICT');
      row.version++;
    },
    async session(row: Row, ttl: number): Promise<unknown> {
      const [last] = await run(`SELECT context FROM agent_kit_messages
        WHERE thread=$1 AND seq<$2 AND received >= $3 AND context IS NOT NULL
        ORDER BY seq DESC LIMIT 1`, row.thread, row.seq, row.at - ttl);
      return last ? JSON.parse(String(last.context)) ?? undefined : undefined;
    },
    async ticket(scope: string, card: string): Promise<Ticket | undefined> {
      const [row] = await run('SELECT document FROM agent_kit_messages WHERE scope=$1 AND card=$2', scope, card);
      return row && JSON.parse(String(row.document)).ticket;
    },
    async retry(scope: string, key: string) {
      return (await run(`UPDATE agent_kit_messages SET stage=CASE WHEN context IS NULL THEN 'work' ELSE 'send' END,
        due=0, attempts=0 WHERE scope=$1 AND event_key=$2 AND stage='failed' RETURNING seq`, scope, key)).length === 1;
    },
  };
}
