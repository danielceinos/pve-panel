import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

test('legacy MCP tokens are revoked once and new expiring tokens survive restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pve-mcp-migration-'));
  const file = path.join(dir, 'panel.db');
  try {
    let db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
        is_admin INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')));
      INSERT INTO users (id, email, password_hash) VALUES (1, 'fixture@example.com', 'fixture');
      CREATE TABLE mcp_tokens (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, name TEXT NOT NULL,
        token_hash TEXT UNIQUE NOT NULL, token_prefix TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')), last_used_at TEXT);
      INSERT INTO mcp_tokens (user_id, name, token_hash, token_prefix) VALUES (1, 'legacy', 'fixture-hash', 'pvep_fixture');
    `);
    db.close();
    const migrate = () => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e',
      "import { db } from './src/db.js'; db.close();"], {
      cwd: process.cwd(), encoding: 'utf8', env: { ...process.env, DOTENV_CONFIG_PATH: path.join(dir, 'no-such.env'),
        DB_PATH: file, JWT_SECRET: 'test-secret', PVE_URL: 'http://localhost:9', PVE_TOKEN_ID: 'test', PVE_TOKEN_SECRET: 'test' },
    });
    let result = migrate();
    assert.equal(result.status, 0, result.stderr);
    db = new DatabaseSync(file);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mcp_tokens').get().n, 0);
    db.exec("INSERT INTO mcp_tokens (user_id, name, token_hash, token_prefix, scope, expires_at) VALUES (1, 'new', 'new-hash', 'pvep_new', 'read', datetime('now', '+1 day'))");
    db.close();
    result = migrate();
    assert.equal(result.status, 0, result.stderr);
    db = new DatabaseSync(file);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mcp_tokens').get().n, 1);
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
