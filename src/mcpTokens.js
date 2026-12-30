// Personal access tokens for MCP clients. A token acts as its user, with the
// same ownership rules and permissions as the panel session. The secret is
// random (256 bit), only its SHA-256 hash is stored, and it is shown once.
// Tokens are read-only unless write access is explicitly requested, and every
// token has a bounded expiration.

import crypto from 'node:crypto';
import { db } from './db.js';
import { config } from './config.js';

export const TOKEN_PREFIX = 'pvep_';
export const MAX_TOKENS = 20;

const hash = (token) => crypto.createHash('sha256').update(token).digest('hex');

// Detect revocations while password confirmation yields to the event loop.
// This complements the user-row recheck; a persisted security version should
// be used as well if multiple panel processes share the same database.
const revocationGeneration = new Map();
export const tokenRevocationGeneration = (userId) => revocationGeneration.get(userId) ?? 0;
function noteRevocation(userId) {
  revocationGeneration.set(userId, tokenRevocationGeneration(userId) + 1);
}

export class McpTokenError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'McpTokenError';
    this.statusCode = status;
    this.expose = true;
  }
}

/** Removes tokens whose bounded lifetime has ended. */
export function pruneExpiredTokens() {
  db.prepare("DELETE FROM mcp_tokens WHERE expires_at IS NULL OR datetime(expires_at) IS NULL OR datetime(expires_at) <= datetime('now')").run();
}

export function listTokens(userId) {
  pruneExpiredTokens();
  return db.prepare(`
    SELECT id, name, token_prefix AS prefix, scope,
           created_at AS createdAt, expires_at AS expiresAt, last_used_at AS lastUsedAt
    FROM mcp_tokens WHERE user_id = ? ORDER BY id DESC
  `).all(userId);
}

export function createToken(userId, name, { scope = 'read', expiresInDays, securityVersion, sessionId } = {}) {
  const clean = String(name ?? '').trim().slice(0, 60);
  if (!clean) throw new McpTokenError(400, 'Give the token a name');
  const cleanScope = scope === 'write' ? 'write' : scope === 'read' || scope === undefined ? 'read' : null;
  if (!cleanScope) throw new McpTokenError(400, 'Scope must be read or write');

  const maxDays = config.mcp.tokenTtlDays;
  let days = maxDays;
  if (expiresInDays !== undefined) {
    if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > maxDays) {
      throw new McpTokenError(400, `Expiry must be between 1 and ${maxDays} days`);
    }
    days = expiresInDays;
  }

  pruneExpiredTokens();
  const token = `${TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
  const prefix = token.slice(0, 12);
  const row = db.prepare(
    `INSERT INTO mcp_tokens (user_id, name, token_hash, token_prefix, scope, expires_at)
     SELECT u.id, ?, ?, ?, ?, datetime('now', ?) FROM users u JOIN sessions s ON s.user_id = u.id
     WHERE u.id = ? AND u.deleting = 0 AND u.security_version = ?
       AND s.id = ? AND s.scope = 'customer' AND s.expires_at > unixepoch()
       AND s.security_version = u.security_version
       AND (SELECT count(*) FROM mcp_tokens WHERE user_id = u.id) < ?
     RETURNING id, created_at AS createdAt, expires_at AS expiresAt`,
  ).get(clean, hash(token), prefix, cleanScope, `+${days} days`, userId, securityVersion, sessionId, MAX_TOKENS);
  if (!row) {
    const count = db.prepare('SELECT count(*) AS n FROM mcp_tokens WHERE user_id = ?').get(userId).n;
    if (count >= MAX_TOKENS) throw new McpTokenError(409, `You already have ${MAX_TOKENS} tokens. Remove one before creating another.`);
    throw new McpTokenError(403, 'Account security changed. Sign in again.');
  }
  return {
    id: row.id,
    name: clean,
    prefix,
    token,
    scope: cleanScope,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
  };
}

export function revokeToken(userId, id) {
  const row = db.prepare(
    'SELECT id, name, token_prefix AS prefix, scope, expires_at AS expiresAt FROM mcp_tokens WHERE id = ? AND user_id = ?',
  ).get(id, userId);
  if (!row) return null;
  db.prepare('DELETE FROM mcp_tokens WHERE id = ? AND user_id = ?').run(id, userId);
  noteRevocation(userId);
  return row;
}

/** Revokes every MCP token of a user (password/security changes). Returns the removed rows. */
export function revokeAllTokens(userId) {
  noteRevocation(userId);
  const rows = db.prepare(
    'SELECT id, name, token_prefix AS prefix, scope FROM mcp_tokens WHERE user_id = ?',
  ).all(userId);
  if (rows.length) db.prepare('DELETE FROM mcp_tokens WHERE user_id = ?').run(userId);
  return rows;
}

/** Resolves an `Authorization: Bearer` token to its account and token metadata, or null. */
export function authenticateToken(raw) {
  if (typeof raw !== 'string' || !raw.startsWith(TOKEN_PREFIX) || raw.length > 200) return null;
  const row = db.prepare(`
    SELECT t.id AS tokenId, t.name AS tokenName, t.token_prefix AS tokenPrefix,
           t.scope AS tokenScope, t.expires_at AS tokenExpiresAt,
           u.id, u.email, u.is_admin, u.can_create,
           u.max_servers, u.max_cores, u.max_memory_mb, u.max_disk_gb, u.deleting
    FROM mcp_tokens t JOIN users u ON u.id = t.user_id
    WHERE t.token_hash = ?
  `).get(hash(raw));
  if (!row || row.deleting) return null;
  const expires = row.tokenExpiresAt ? Date.parse(`${row.tokenExpiresAt.replace(' ', 'T')}Z`) : NaN;
  if (!Number.isFinite(expires) || expires <= Date.now()) {
    db.prepare('DELETE FROM mcp_tokens WHERE id = ?').run(row.tokenId);
    return null;
  }
  db.prepare("UPDATE mcp_tokens SET last_used_at = datetime('now') WHERE id = ?").run(row.tokenId);
  return {
    tokenId: row.tokenId,
    token: {
      id: row.tokenId,
      name: row.tokenName,
      prefix: row.tokenPrefix,
      scope: row.tokenScope === 'write' ? 'write' : 'read',
      expiresAt: row.tokenExpiresAt,
    },
    account: {
      id: row.id,
      email: row.email,
      is_admin: row.is_admin,
      can_create: row.can_create,
      max_servers: row.max_servers,
      max_cores: row.max_cores,
      max_memory_mb: row.max_memory_mb,
      max_disk_gb: row.max_disk_gb,
      deleting: row.deleting,
    },
  };
}
