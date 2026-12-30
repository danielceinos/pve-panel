import '../support/unit-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import authPlugin from '../../src/auth.js';
import { db } from '../../src/db.js';
import { authEpoch, createAuthTransaction, authTransactionIsValid, takeAuthTransaction } from '../../src/sessions.js';

test('internal dispatch is bound to an allowed method and destination, and ends after use', async () => {
  const id = Number(db.prepare("INSERT INTO users (email, password_hash) VALUES ('internal@example.com', 'x')").run().lastInsertRowid);
  const app = Fastify();
  await app.register(cookie);
  await app.register(rateLimit, { global: false });
  await app.register(authPlugin, { scope: 'customer' });
  app.get('/api/vms', { preHandler: app.authenticate }, async (req) => ({ id: req.account.id }));
  app.get('/api/account/mcp-tokens', { preHandler: app.authenticate }, async () => ({ tokens: [] }));
  await app.ready();
  try {
    assert.throws(() => app.createInternalSession(id, { method: 'GET', url: '/api/account/mcp-tokens' }));
    assert.throws(() => app.createInternalSession(id, { method: 'POST', url: '/api/auth/logout' }));
    assert.throws(() => app.createInternalSession(id, { method: 'GET', url: '/api/vms/../account/mcp-tokens' }));
    const internal = app.createInternalSession(id, { method: 'GET', url: '/api/vms' });
    const headers = { authorization: `Bearer ${internal.token}` };
    assert.equal((await app.inject({ method: 'GET', url: '/api/vms', headers })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/api/account/mcp-tokens', headers })).statusCode, 401);
    assert.equal((await app.inject({ method: 'GET', url: '/api/auth/me', headers })).statusCode, 401);
    internal.end();
    assert.equal((await app.inject({ method: 'GET', url: '/api/vms', headers })).statusCode, 401);
  } finally {
    await app.close();
  }
});

test('anonymous sign-in transactions are single-use and security changes advance the epoch', () => {
  const id = Number(db.prepare("INSERT INTO users (email, password_hash) VALUES ('epoch@example.com', 'x')").run().lastInsertRowid);
  const epoch = authEpoch();
  const tx = createAuthTransaction('customer');
  assert.equal(authTransactionIsValid(tx, 'customer'), true);
  assert.equal(takeAuthTransaction(tx, 'admin'), false);
  assert.equal(takeAuthTransaction(tx, 'customer'), true);
  assert.equal(takeAuthTransaction(tx, 'customer'), false);
  db.prepare('UPDATE users SET security_version = security_version + 1 WHERE id = ?').run(id);
  assert.equal(authEpoch(), epoch + 1);
});

test('legacy database upgrade preserves accounts and durable sessions across restarts', () => {
  const file = path.join(path.dirname(process.env.DB_PATH), 'legacy.db');
  const legacy = new DatabaseSync(file);
  legacy.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL COLLATE NOCASE,
    password_hash TEXT NOT NULL, is_admin INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')));
    INSERT INTO users (id, email, password_hash) VALUES (10, 'legacy@example.com', 'x');`);
  legacy.close();
  const env = { ...process.env, DB_PATH: file };
  const create = `import { db } from './src/db.js';
    import { createSession } from './src/sessions.js';
    const user = db.prepare('SELECT email, security_version FROM users WHERE id = 10').get();
    console.log(JSON.stringify({ user, session: createSession(10, 'customer', 600) }));`;
  const output = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', create],
    { cwd: path.resolve('.'), env, encoding: 'utf8' });
  const { user, session } = JSON.parse(output);
  assert.equal(user.email, 'legacy@example.com');
  assert.equal(user.security_version, 1);
  const verify = `import { sessionIsValid } from './src/sessions.js';
    console.log(sessionIsValid(process.argv[1], 10, 'customer', 1));`;
  const result = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', verify, session.id],
    { cwd: path.resolve('.'), env, encoding: 'utf8' });
  assert.equal(result.trim(), 'true');
});
