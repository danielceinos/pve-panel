// Personal access tokens for MCP clients. A token acts as its user, with the
// same ownership rules and permissions as the panel session. The secret is
// random (256 bit), only its SHA-256 hash is stored, and it is shown once.

import crypto from 'node:crypto';
import { db } from './db.js';

export const TOKEN_PREFIX = 'pvep_';
export const MAX_TOKENS = 20;

const hash = (token) => crypto.createHash('sha256').update(token).digest('hex');

export class McpTokenError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'McpTokenError';
    this.statusCode = status;
    this.expose = true;
  }
}

export function listTokens(userId) {
  return db.prepare(`
    SELECT id, name, token_prefix AS prefix, created_at AS createdAt, last_used_at AS lastUsedAt
    FROM mcp_tokens WHERE user_id = ? ORDER BY id DESC
  `).all(userId);
}

export function createToken(userId, name) {
  const clean = String(name ?? '').trim().slice(0, 60);
  if (!clean) throw new McpTokenError(400, 'Give the token a name');
  const count = db.prepare('SELECT COUNT(*) AS n FROM mcp_tokens WHERE user_id = ?').get(userId).n;
  if (count >= MAX_TOKENS) {
    throw new McpTokenError(409, `You already have ${MAX_TOKENS} tokens. Remove one before creating another.`);
  }
  const token = `${TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
  const prefix = token.slice(0, 12);
  const { lastInsertRowid } = db.prepare(
    'INSERT INTO mcp_tokens (user_id, name, token_hash, token_prefix) VALUES (?, ?, ?, ?)',
  ).run(userId, clean, hash(token), prefix);
  const row = db.prepare(
    'SELECT created_at AS createdAt FROM mcp_tokens WHERE id = ?',
  ).get(lastInsertRowid);
  return { id: Number(lastInsertRowid), name: clean, prefix, token, createdAt: row.createdAt };
}

export function revokeToken(userId, id) {
  const row = db.prepare(
    'SELECT id, name, token_prefix AS prefix FROM mcp_tokens WHERE id = ? AND user_id = ?',
  ).get(id, userId);
  if (!row) return null;
  db.prepare('DELETE FROM mcp_tokens WHERE id = ? AND user_id = ?').run(id, userId);
  return row;
}

/** Resolves an `Authorization: Bearer` token to its account, or null. */
export function authenticateToken(raw) {
  if (typeof raw !== 'string' || !raw.startsWith(TOKEN_PREFIX) || raw.length > 200) return null;
  const row = db.prepare(`
    SELECT t.id AS tokenId, u.id, u.email, u.is_admin, u.can_create,
           u.max_servers, u.max_cores, u.max_memory_mb, u.max_disk_gb, u.deleting
    FROM mcp_tokens t JOIN users u ON u.id = t.user_id
    WHERE t.token_hash = ?
  `).get(hash(raw));
  if (!row || row.deleting) return null;
  db.prepare("UPDATE mcp_tokens SET last_used_at = datetime('now') WHERE id = ?").run(row.tokenId);
  return {
    tokenId: row.tokenId,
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
