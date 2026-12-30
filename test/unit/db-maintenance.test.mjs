import '../support/unit-env.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { db } from '../../src/db.js';

test('making a database copy preserves the state of work still in progress', () => {
  const { lastInsertRowid: userId } = db.prepare('INSERT INTO users (email, password_hash) VALUES (?, ?)')
    .run('backup-test@example.com', 'unused');
  db.prepare('INSERT INTO vms (vmid, user_id, state) VALUES (?, ?, ?)').run(101, userId, 'creating');
  const target = path.join(path.dirname(process.env.DB_PATH), 'copy.db');
  const script = fileURLToPath(new URL('../../scripts/backup-db.js', import.meta.url));

  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, target]);
  if (process.platform !== 'win32') assert.equal(statSync(target).mode & 0o077, 0);

  const copy = new DatabaseSync(target, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT state FROM vms WHERE vmid = 101').get().state, 'creating');
    assert.equal(copy.prepare('SELECT state FROM vms WHERE vmid = 101').get().state, 'creating');
  } finally {
    copy.close();
  }
});
