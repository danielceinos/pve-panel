// Server-side session records and per-account security versions.
//
// A sign-in token is only accepted when it names a live session row for the
// same account and scope, and carries the account's current security version.
// Logging out removes that one session; any credential or account-security
// change bumps the version, which revokes every session at once and also
// rejects outstanding pending sign-in flows.

import crypto from 'node:crypto';
import { db } from './db.js';

const insertSession = db.prepare(`
  INSERT INTO sessions (id, user_id, scope, security_version, expires_at)
  SELECT ?, id, ?, security_version, ? FROM users
  WHERE id = ? AND security_version = ? AND deleting = 0 AND (? NOT LIKE 'admin%' OR is_admin = 1)
`);
const findSession = db.prepare(`
  SELECT s.id, s.user_id, s.scope, s.security_version, s.expires_at,
         u.security_version AS current_version, u.deleting, u.is_admin
  FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?
`);
const deleteOne = db.prepare('DELETE FROM sessions WHERE id = ? AND user_id = ? AND scope = ?');
const deleteExpired = db.prepare('DELETE FROM sessions WHERE expires_at <= ?');
const getVersion = db.prepare('SELECT security_version FROM users WHERE id = ?');

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** Current security version of an account, or null if the account is gone. */
export function securityVersion(userId) {
  const row = getVersion.get(userId);
  return Number.isInteger(row?.security_version) ? row.security_version : null;
}

export function authEpoch() {
  return db.prepare('SELECT value FROM auth_epoch WHERE id = 1').get().value;
}

export function createAuthTransaction(scope) {
  db.prepare('DELETE FROM auth_transactions WHERE expires_at <= ?').run(nowSeconds());
  const id = crypto.randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO auth_transactions (id, scope, expires_at) VALUES (?, ?, ?)')
    .run(id, scope, nowSeconds() + 600);
  return id;
}

export function takeAuthTransaction(id, scope) {
  if (typeof id !== 'string') return false;
  const row = db.prepare('DELETE FROM auth_transactions WHERE id = ? AND scope = ? RETURNING expires_at').get(id, scope);
  return !!row && row.expires_at > nowSeconds();
}

export function authTransactionIsValid(id, scope) {
  if (typeof id !== 'string') return false;
  return !!db.prepare('SELECT 1 FROM auth_transactions WHERE id = ? AND scope = ? AND expires_at > ?')
    .get(id, scope, nowSeconds());
}

/** Creates a durable session row and returns its id and version. */
export function createSession(userId, scope, ttlSeconds, version = securityVersion(userId)) {
  if (!Number.isInteger(version)) throw Object.assign(new Error('Sign in to continue'), { statusCode: 401 });
  const now = nowSeconds();
  deleteExpired.run(now);
  const id = crypto.randomBytes(32).toString('base64url');
  const result = insertSession.run(id, scope, now + ttlSeconds, userId, version, scope);
  if (!result.changes) throw Object.assign(new Error('Sign in to continue'), { statusCode: 401 });
  return { id, version };
}

/** True when the row exists, belongs to the account/scope, and is still valid. */
export function sessionIsValid(id, userId, scope, version, now = nowSeconds()) {
  if (typeof id !== 'string' || !id || !Number.isInteger(version)) return false;
  const row = findSession.get(id);
  return !!row
    && row.user_id === userId
    && row.scope === scope
    && row.security_version === version
    && row.current_version === version
    && !row.deleting
    && (!scope.startsWith('admin') || !!row.is_admin)
    && row.expires_at > now;
}

/** Ends one session (the current one on logout), without touching the others. */
export function revokeSession(id, userId, scope) {
  if (typeof id !== 'string' || !id) return 0;
  return Number(deleteOne.run(id, userId, scope).changes);
}

