import '../support/unit-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

// A legacy record can have the current owner's VMID and a newer timestamp.
// That is not proof of which archive the old runner actually recorded.
test('legacy backup records stay unlinked across migrations and assignments', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pve-backup-migration-'));
  const file = path.join(dir, 'panel.db');
  try {
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, is_admin INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')));
      CREATE TABLE vms (vmid INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), type TEXT NOT NULL DEFAULT 'qemu', label TEXT, assigned_at TEXT);
      CREATE TABLE backups (volid TEXT PRIMARY KEY, vmid INTEGER NOT NULL, user_id INTEGER NOT NULL, storage TEXT NOT NULL, kind TEXT NOT NULL, created_at TEXT NOT NULL);
      INSERT INTO users (id,email,password_hash) VALUES (1,'one@example.com','x'), (2,'two@example.com','x');
      INSERT INTO vms (vmid,user_id,assigned_at) VALUES (101,1,'2020-01-01T00:00:00Z');
      INSERT INTO backups VALUES ('pbs:backup/vm/101/old',101,1,'pbs','manual','2021-01-01T00:00:00Z');
    `);
    db.close();
    const runMigration = () => {
      const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', `await import(${JSON.stringify(new URL('../../src/db.js', import.meta.url).href)})`], {
        env: { ...process.env, DB_PATH: file, DOTENV_CONFIG_PATH: path.join(dir, 'missing') }, encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr);
    };
    runMigration();
    const check = new DatabaseSync(file);
    const first = check.prepare('SELECT assignment_token FROM vms WHERE vmid = 101').get().assignment_token;
    assert.ok(first);
    assert.deepEqual({ ...check.prepare('SELECT assignment_token, provenance FROM backups').get() }, { assignment_token: null, provenance: null });
    check.exec('UPDATE vms SET user_id = 2 WHERE vmid = 101; UPDATE vms SET user_id = 1 WHERE vmid = 101;');
    assert.notEqual(check.prepare('SELECT assignment_token FROM vms WHERE vmid = 101').get().assignment_token, first);
    check.close();
    runMigration();
    const reopened = new DatabaseSync(file);
    assert.deepEqual({ ...reopened.prepare('SELECT assignment_token, provenance FROM backups').get() }, { assignment_token: null, provenance: null });
    reopened.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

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
        console.log(JSON.stringify({ vm: db.prepare('SELECT assignment_token, lifecycle_id FROM vms WHERE vmid = 101').get(),
          job: db.prepare('SELECT assignment_token, lifecycle_id, storage FROM backup_jobs').get(),
          schedules: db.prepare('SELECT count(*) AS n FROM backup_schedules').get().n }));
      `], { cwd: path.resolve('test/unit/../..'), env: { ...process.env, DB_PATH: file }, encoding: 'utf8' });
      assert.equal(p.status, 0, p.stderr);
      return JSON.parse(p.stdout);
    };
    const first = migrate();
    assert.ok(first.vm.assignment_token && first.vm.lifecycle_id);
    assert.deepEqual(first.job, { assignment_token: null, lifecycle_id: null, storage: null });
    assert.equal(first.schedules, 0);
    const upgraded = new DatabaseSync(file);
    upgraded.prepare(`INSERT INTO backup_schedules (vmid, user_id, frequency, hour, minute, keep, next_run_at, assignment_token)
      VALUES (101, 1, 'daily', 0, 0, 1, '2000-01-01', ?)`).run(first.vm.assignment_token);
    upgraded.close();
    const second = migrate();
    assert.deepEqual(second.vm, first.vm);
    assert.equal(second.schedules, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
