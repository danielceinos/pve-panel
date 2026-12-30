import '../support/unit-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

test('legacy jobs fail closed and schedules are discarded only during migration', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-migration-'));
  const file = path.join(dir, 'old.db');
  try {
    const old = new DatabaseSync(file);
    old.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, is_admin INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')));
      CREATE TABLE vms (vmid INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, type TEXT NOT NULL DEFAULT 'qemu', label TEXT);
      CREATE TABLE backup_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, vmid INTEGER NOT NULL, user_id INTEGER NOT NULL, action TEXT NOT NULL,
        kind TEXT, options TEXT, state TEXT NOT NULL, step TEXT, upid TEXT, node TEXT, volid TEXT, error TEXT, started_at TEXT NOT NULL DEFAULT (datetime('now')), finished_at TEXT);
      CREATE TABLE backup_schedules (vmid INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, frequency TEXT NOT NULL, weekday INTEGER,
        hour INTEGER NOT NULL, minute INTEGER NOT NULL, keep INTEGER NOT NULL, next_run_at TEXT NOT NULL, last_run_at TEXT, last_error TEXT);
      INSERT INTO users (id, email, password_hash) VALUES (1, 'a@example.com', 'x');
      INSERT INTO vms (vmid, user_id) VALUES (101, 1);
      INSERT INTO backup_jobs (vmid, user_id, action, state) VALUES (101, 1, 'restore', 'queued');
      INSERT INTO backup_schedules (vmid, user_id, frequency, hour, minute, keep, next_run_at) VALUES (101, 1, 'daily', 0, 0, 1, '2000-01-01');
    `);
    old.close();
    const migrate = () => {
      const p = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', `
        import { db } from './src/db.js';
        console.log(JSON.stringify({ vm: db.prepare('SELECT assignment_id, lifecycle_id FROM vms WHERE vmid = 101').get(),
          job: db.prepare('SELECT assignment_id, lifecycle_id, storage FROM backup_jobs').get(),
          schedules: db.prepare('SELECT count(*) AS n FROM backup_schedules').get().n }));
      `], { cwd: path.resolve('test/unit/../..'), env: { ...process.env, DB_PATH: file }, encoding: 'utf8' });
      assert.equal(p.status, 0, p.stderr);
      return JSON.parse(p.stdout);
    };
    const first = migrate();
    assert.ok(first.vm.assignment_id && first.vm.lifecycle_id);
    assert.deepEqual(first.job, { assignment_id: null, lifecycle_id: null, storage: null });
    assert.equal(first.schedules, 0);
    const upgraded = new DatabaseSync(file);
    upgraded.prepare(`INSERT INTO backup_schedules (vmid, user_id, frequency, hour, minute, keep, next_run_at, assignment_id)
      VALUES (101, 1, 'daily', 0, 0, 1, '2000-01-01', ?)`).run(first.vm.assignment_id);
    upgraded.close();
    const second = migrate();
    assert.deepEqual(second.vm, first.vm);
    assert.equal(second.schedules, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
