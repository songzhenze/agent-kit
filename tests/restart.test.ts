import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Pool } from 'pg';
import { postgresStore, type Task } from '../src/index.js';

const worker = fileURLToPath(new URL('./worker.js', import.meta.url));
const url = process.env.TEST_DATABASE_URL;
for (const db of ['SQLite', 'PostgreSQL']) {
  for (const crash of [false, true]) {
    const scenario = crash ? '写入后强制终止，重启只标记待核对' : '重启后从检查点批准，不重新读取或生成';
    test(db + ' 跨进程 ' + scenario, {
      skip: db === 'PostgreSQL' && !url && '需要专用 TEST_DATABASE_URL',
    }, async (t) => {
      const project = 'restart-' + randomUUID();
      const directory = mkdtempSync(join(tmpdir(), 'agent-kit-restart-'));
      t.after(() => rmSync(directory, { recursive: true, force: true }));
      if (db === 'PostgreSQL') t.after(async () => {
        const store = await postgresStore(url!);
        const pool = new Pool({ connectionString: url });
        try {
          for (const task of await store.ledger.list(project)) await store.saver.deleteThread(project + '/' + task.id);
          await pool.query('DELETE FROM agent_kit_tasks WHERE project = $1', [project]);
        } finally { await Promise.all([store.close(), pool.end()]); }
      });

      function child(mode: string, id = '', expected: number | 'SIGKILL' = 0) {
        const result = spawnSync(process.execPath, [worker, mode, directory, project, id, db],
          { encoding: 'utf8', timeout: 20_000 });
        assert.ifError(result.error);
        assert.equal(result.signal ?? result.status, expected, result.stderr);
        return result.stdout;
      }
      const prepared: Task = JSON.parse(child('prepare'));
      assert.equal(prepared.status, 'waiting', prepared.error);
      assert.deepEqual(prepared.result, { body: 'cross-process' });
      const id = prepared.id;
      if (crash) child('crash', id, 'SIGKILL');
      else {
        const approved: Task = JSON.parse(child('approve', id));
        assert.equal(approved.status, 'succeeded', approved.error);
        assert.deepEqual(approved.receipt, { saved: 'cross-process' });
      }
      const { before, task } = JSON.parse(child('recover', id));
      assert.equal(before, crash ? 'executing' : 'succeeded');
      assert.equal(task.status, crash ? 'uncertain' : 'succeeded');
      assert.equal(task.revision, 4);
      assert.equal(child('approve', id, 2), 'CONFLICT');
      assert.equal(readFileSync(join(directory, 'writes.log'), 'utf8'), project + '/' + id + '\n');
    });
  }
}
