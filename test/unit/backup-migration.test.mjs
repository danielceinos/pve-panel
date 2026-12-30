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
        env: { ...process.env, DB_PATH: file, DOTENV_CONFIG_PATH: path.join(dir, 'missing'), JWT_SECRET: 'unit-test-secret-unit-test-secret', PVE_URL: 'http://127.0.0.1:9', PVE_TOKEN_ID: 'panel@pve!panel', PVE_TOKEN_SECRET: 'x' }, encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr);
    };
    runMigration();
    const check = new DatabaseSync(file);
    const first = check.prepare('SELECT assignment_id FROM vms WHERE vmid = 101').get().assignment_id;
    assert.ok(first);
    assert.deepEqual({ ...check.prepare('SELECT assignment_id, provenance FROM backups').get() }, { assignment_id: null, provenance: null });
    check.exec('UPDATE vms SET user_id = 2 WHERE vmid = 101; UPDATE vms SET user_id = 1 WHERE vmid = 101;');
    assert.notEqual(check.prepare('SELECT assignment_id FROM vms WHERE vmid = 101').get().assignment_id, first);
    check.close();
    runMigration();
    const reopened = new DatabaseSync(file);
    assert.deepEqual({ ...reopened.prepare('SELECT assignment_id, provenance FROM backups').get() }, { assignment_id: null, provenance: null });
    reopened.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
