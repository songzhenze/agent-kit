import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Pool } from 'pg';
import { memoryRepository, memorySchema, type MemoryRepository } from './memory.js';
import { knowledgeRepository, knowledgeSchema } from './knowledge.js';
import { spendRepository, spendSchema, type SpendStore } from './spend.js';
import type { Task } from './types.js';

export interface Ledger {
  spend?: SpendStore;
  memory?: MemoryRepository;
  knowledge?: ReturnType<typeof knowledgeRepository>;
  create(task: Task): Promise<Task>;
  get(project: string, id: string): Promise<Task | undefined>;
  replace(task: Task, expectedRevision: number): Promise<boolean>;
  list(project: string, status?: Task['status']): Promise<Task[]>;
  close(): Promise<void>;
}

// The ledger is independent of the graph checkpointer. Only identity, CAS and lookup
// columns are indexed or compared in SQL. The document is the full task snapshot.
const schema = `
  CREATE TABLE IF NOT EXISTS agent_kit_tasks (
    project TEXT NOT NULL, id TEXT NOT NULL, request_key TEXT NOT NULL,
    agent TEXT NOT NULL, version TEXT NOT NULL, created_at BIGINT NOT NULL,
    revision BIGINT NOT NULL CHECK (revision >= 0), updated_at BIGINT NOT NULL,
    status TEXT NOT NULL, document TEXT NOT NULL,
    PRIMARY KEY (project, id), UNIQUE (project, request_key)
  );
  CREATE INDEX IF NOT EXISTS agent_kit_tasks_recent
    ON agent_kit_tasks (project, updated_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS agent_kit_tasks_by_status
    ON agent_kit_tasks (project, status, updated_at DESC, id DESC);
`;

type Row = Record<string, unknown>;
type Query = (sql: string, values: (string | number)[]) => Promise<Row[]>;

function decode(row: Row): Task {
  if (typeof row.document !== 'string') throw new Error('LEDGER_ERROR');
  return JSON.parse(row.document) as Task;
}

// Driver exceptions can include task contents, connection details or file paths.
async function guarded<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); }
  catch { throw new Error('LEDGER_ERROR'); }
}

function ledger(query: Query, close: () => Promise<void>): Ledger {
  return {
    spend: spendRepository(query),
    memory: memoryRepository(query),
    knowledge: knowledgeRepository(query),
    create: (task) => guarded(async () => {
      const { project, id, requestKey, agent, version, createdAt, revision, updatedAt, status } = task;
      if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('LEDGER_ERROR');
      const [inserted] = await query(`INSERT INTO agent_kit_tasks
        (project, id, request_key, agent, version, created_at, revision, updated_at, status, document)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        ON CONFLICT (project, request_key) DO NOTHING RETURNING document`,
      [project, id, requestKey, agent, version, createdAt, revision, updatedAt, status, JSON.stringify(task)]);
      if (inserted) return decode(inserted);

      // Use a fresh PostgreSQL snapshot after a competing insertion commits. A SELECT
      // inside the original INSERT's CTE might not yet see the winning document.
      const [existing] = await query(
        'SELECT document FROM agent_kit_tasks WHERE project = $1 AND request_key = $2',
        [project, requestKey],
      );
      if (!existing) throw new Error('LEDGER_ERROR');
      return decode(existing);
    }),

    get: (project, id) => guarded(async () => {
      const [row] = await query('SELECT document FROM agent_kit_tasks WHERE project = $1 AND id = $2', [project, id]);
      return row && decode(row);
    }),

    replace: (task, expectedRevision) => guarded(async () => {
      if (!Number.isSafeInteger(expectedRevision) || !Number.isSafeInteger(task.revision) ||
          task.revision !== expectedRevision + 1) return false;
      const rows = await query(`UPDATE agent_kit_tasks
        SET revision = $1, updated_at = $2, status = $3, document = $4
        WHERE project = $5 AND id = $6 AND revision = $7
          AND agent = $8 AND version = $9 AND request_key = $10 AND created_at = $11
        RETURNING id`,
      [task.revision, task.updatedAt, task.status, JSON.stringify(task), task.project, task.id,
        expectedRevision, task.agent, task.version, task.requestKey, task.createdAt]);
      return rows.length === 1;
    }),

    list: (project, status) => guarded(async () => {
      const where = status === undefined ? 'project = $1' : 'project = $1 AND status = $2';
      const rows = await query(`SELECT document FROM agent_kit_tasks WHERE ${where}
        ORDER BY updated_at DESC, id DESC LIMIT 100`, status === undefined ? [project] : [project, status]);
      return rows.map(decode);
    }),
    close: () => guarded(close),
  };
}

export function sqliteLedger(path: string): Ledger {
  let connection: DatabaseSync | undefined;
  try {
    if (!path.trim()) throw new Error('LEDGER_ERROR');
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      closeSync(openSync(path, 'a', 0o600));
    }
    const db = connection = new DatabaseSync(path, { timeout: 5000 });
    db.exec('PRAGMA secure_delete = ON;');
    db.exec(schema + memorySchema(false) + knowledgeSchema + spendSchema);
    return ledger(async (sql, values) => {
      // SQLite treats PostgreSQL's $1, $2, ... placeholders as named parameters.
      const bindings = Object.fromEntries(values.map((value, i) => [`$${i + 1}`, value]));
      return db.prepare(sql).all(bindings);
    }, async () => db.close());
  } catch {
    connection?.close();
    throw new Error('LEDGER_ERROR');
  }
}

export async function postgresLedger(connectionString: string): Promise<Ledger> {
  return guarded(async () => {
    if (!connectionString.trim()) throw new Error('LEDGER_ERROR');
    const pool = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
    // Idle client failures are handled by the pool. Do not log its raw error payload.
    pool.on('error', () => {});
    try {
      await pool.query(schema + memorySchema(true) + knowledgeSchema + spendSchema);
      return ledger(async (sql, values) => (await pool.query<Row>(sql, values)).rows, () => pool.end());
    } catch {
      await pool.end();
      throw new Error('LEDGER_ERROR');
    }
  });
}
