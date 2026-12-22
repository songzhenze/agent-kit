import { mkdirSync, closeSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';
import { MemorySaver } from '@langchain/langgraph';
import type { BaseCheckpointSaver } from '@langchain/langgraph-checkpoint';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite';
import { sqliteLedger, postgresLedger, type Ledger } from './ledger.js';
import { KitError } from './types.js';

export interface Storage {
  ledger: Ledger;
  saver: BaseCheckpointSaver;
  close(): Promise<void>;
}

export function memoryStore(): Storage {
  const ledger = sqliteLedger(':memory:');
  return { ledger, saver: new MemorySaver(), close: () => ledger.close() };
}

export function sqliteStore(directory: string): Storage {
  if (!directory.trim()) throw new KitError('INVALID_CONFIG');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'checkpoints.sqlite');
  closeSync(openSync(path, 'a', 0o600));
  const saver = SqliteSaver.fromConnString(path);
  try {
    const ledger = sqliteLedger(join(directory, 'tasks.sqlite'));
    return { ledger, saver, async close() {
      try { await ledger.close(); } finally { saver.db.close(); }
    } };
  } catch {
    saver.db.close();
    throw new KitError('INVALID_CONFIG');
  }
}

export async function postgresStore(url: string): Promise<Storage> {
  if (!/^postgres(ql)?:\/\//.test(url)) throw new KitError('INVALID_CONFIG');
  const pool = new Pool({ connectionString: url, connectionTimeoutMillis: 5000 });
  // The pool retires disconnected idle clients. Never emit the raw driver error.
  pool.on('error', () => {});
  const saver = new PostgresSaver(pool);
  try {
    await saver.setup();
    const ledger = await postgresLedger(url);
    return { ledger, saver, async close() {
      try { await ledger.close(); } finally { await saver.end(); }
    } };
  } catch {
    await saver.end();
    throw new KitError('INVALID_CONFIG');
  }
}
