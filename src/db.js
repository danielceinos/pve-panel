import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

fs.mkdirSync(path.dirname(path.resolve(config.dbPath)), { recursive: true });

// Node's built-in SQLite: no native build step needed on any platform.
export const db = new DatabaseSync(config.dbPath);
db.exec('PRAGMA busy_timeout = 10000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

function usersTableSql(name, { ifNotExists = true } = {}) {
  return `CREATE TABLE ${ifNotExists ? 'IF NOT EXISTS ' : ''}${name} (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    email         TEXT UNIQUE NOT NULL COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    is_admin      INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    can_create    INTEGER NOT NULL DEFAULT 0,
    max_servers   INTEGER NOT NULL DEFAULT 0,
    max_cores     INTEGER NOT NULL DEFAULT 0,
    max_memory_mb INTEGER NOT NULL DEFAULT 0,
    max_disk_gb   INTEGER NOT NULL DEFAULT 0,
    totp_secret   TEXT,
    totp_pending  TEXT,
    totp_enabled  INTEGER NOT NULL DEFAULT 0,
    totp_required INTEGER NOT NULL DEFAULT 0,
    totp_last_step INTEGER,
    recovery_codes TEXT,
    oidc_issuer   TEXT,
    oidc_subject  TEXT,
    deleting      INTEGER NOT NULL DEFAULT 0,
    deletion_error TEXT,
    password_set  INTEGER NOT NULL DEFAULT 1,
    invite_token_hash TEXT,
    invite_expires TEXT,
    invited_at    TEXT,
    webauthn_user_id TEXT,
    expiry_mode   TEXT,
    expiry_days   INTEGER,
    expiry_date   TEXT,
    expiry_self_extend INTEGER NOT NULL DEFAULT 0,
    max_backups   INTEGER
  )`;
}

const quoteIdent = (name) => `"${String(name).replaceAll('"', '""')}"`;

// The highest user id ever referenced anywhere. Deleted accounts can still be
// named in audit_log, backups and other historic rows, so those ids must never
// be handed out again.
function maxKnownUserId() {
  const maxId = (sql) => {
    const statement = db.prepare(sql);
    statement.setReadBigInts(true);
    return statement.get().maxId ?? 0n;
  };
  let max = maxId('SELECT COALESCE(MAX(id), 0) AS maxId FROM users');
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'").get()) {
    const seq = maxId("SELECT MAX(seq) AS maxId FROM sqlite_sequence WHERE name = 'users'");
    if (seq > max) max = seq;
  }
  const tables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
  ).all();
  for (const { name } of tables) {
    if (name === 'users') continue;
    const quoted = quoteIdent(name);
    const hasUserId = db.prepare(`PRAGMA table_info(${quoted})`).all().some((c) => c.name === 'user_id');
    if (!hasUserId) continue;
    const value = maxId(`SELECT MAX(user_id) AS maxId FROM ${quoted} WHERE typeof(user_id) = 'integer'`);
    if (value > max) max = value;
  }
  return max;
}

// Older databases used `INTEGER PRIMARY KEY`, which reuses the largest id once
// that account is deleted. Rebuild the table as AUTOINCREMENT, keeping every
// row, column, index and trigger, and move the sequence past every historic id.
function migrateUsersIdentity() {
  // Keep views and other tables referring to "users" valid during the swap.
  db.exec('PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON;');
  try {
    db.exec('BEGIN IMMEDIATE;');
    try {
      // Take the schema and high-water snapshot only after acquiring the write
      // lock. Another process may have migrated and allocated ids while we waited.
      const { sql } = db.prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'"
      ).get();
      const tablePrefix = /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:users|"users"|`users`|\[users\])(?=\s*\()/i;
      const primaryKey = /(\(\s*(?:id|"id"|`id`|\[id\])\s+INTEGER\s+PRIMARY\s+KEY)(\s+AUTOINCREMENT)?(?=\s*[,\)])/i;
      const key = sql.match(primaryKey);
      if (!tablePrefix.test(sql) || !key) {
        throw new Error('Cannot migrate users: unsupported table schema');
      }
      if (key[2]) {
        db.exec('COMMIT;');
        return;
      }

      const oldColumns = db.prepare('PRAGMA table_xinfo(users)').all()
        .filter((c) => c.hidden === 0).map((c) => c.name);
      const indexes = db.prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'users' AND sql IS NOT NULL"
      ).all().map((r) => r.sql);
      const triggers = db.prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'users' AND sql IS NOT NULL"
      ).all().map((r) => r.sql);
      const highWater = maxKnownUserId();

      // Preserve the original definitions, including columns unknown to this
      // version, constraints and generated columns. Refuse an unexpected
      // schema rather than rebuilding it incompletely.
      const newSql = sql.replace(tablePrefix, 'CREATE TABLE users_new')
        .replace(primaryKey, '$1 AUTOINCREMENT');
      db.exec(newSql);
      const columns = oldColumns.map(quoteIdent).join(', ');
      db.exec(`INSERT INTO users_new (${columns}) SELECT ${columns} FROM users;`);
      db.exec('DROP TABLE users; ALTER TABLE users_new RENAME TO users;');
      for (const sql of indexes) db.exec(sql);
      for (const sql of triggers) db.exec(sql);
      if (highWater > 0n) {
        db.exec("DELETE FROM sqlite_sequence WHERE name IN ('users', 'users_new')");
        db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('users', ?)").run(highWater);
      }
      db.exec('COMMIT;');
    } catch (err) {
      db.exec('ROLLBACK;');
      throw err;
    }
  } finally {
    db.exec('PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON;');
  }
}

db.exec(`
  ${usersTableSql('users')};

  -- Which customer owns which guest. This table is the source of truth
  -- for every permission check in the panel.
  CREATE TABLE IF NOT EXISTS vms (
    vmid    INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    type    TEXT NOT NULL DEFAULT 'qemu' CHECK (type IN ('qemu', 'lxc')),
    label   TEXT
  );

  -- Tasks started through the panel, so users can only poll their own.
  CREATE TABLE IF NOT EXISTS tasks (
    upid       TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    vmid       INTEGER NOT NULL,
    node       TEXT NOT NULL,
    action     TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS audit_log (
    id         INTEGER PRIMARY KEY,
    user_id    INTEGER,
    vmid       INTEGER,
    action     TEXT NOT NULL,
    detail     TEXT,
    ip         TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

migrateUsersIdentity();

// ---- Migrations for existing databases -----------------------------------
function addColumn(table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (columns.includes(column)) return;
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  } catch (err) {
    // Another starting process may have added the same column after our check.
    if (!/duplicate column name/i.test(err.message)
      || !db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column)) throw err;
  }
}

// Self-service server creation (off unless an admin enables it per customer)
addColumn('users', 'can_create', 'INTEGER NOT NULL DEFAULT 0');
addColumn('users', 'max_servers', 'INTEGER NOT NULL DEFAULT 0');
addColumn('users', 'max_cores', 'INTEGER NOT NULL DEFAULT 0');
addColumn('users', 'max_memory_mb', 'INTEGER NOT NULL DEFAULT 0');
addColumn('users', 'max_disk_gb', 'INTEGER NOT NULL DEFAULT 0');

// ready | creating | failed | deleting
addColumn('vms', 'state', "TEXT NOT NULL DEFAULT 'ready'");
addColumn('vms', 'error', 'TEXT');
addColumn('vms', 'created_by_customer', 'INTEGER NOT NULL DEFAULT 0');
addColumn('vms', 'spec', 'TEXT'); // JSON: requested { cores, memoryMb, diskGb }
// Existing assignments are deliberately left unverified until an admin reassigns them.
addColumn('vms', 'guest_uid', 'TEXT');
addColumn('vms', 'guest_rtime', 'INTEGER');
// Distinguish assignments even if the same guest later returns to the same owner.
addColumn('vms', 'assignment_token', 'TEXT');
db.exec(`
  UPDATE vms SET assignment_token = lower(hex(randomblob(16))) WHERE assignment_token IS NULL;
  CREATE TRIGGER IF NOT EXISTS vms_identity_assignment_insert AFTER INSERT ON vms
  BEGIN UPDATE vms SET assignment_token = lower(hex(randomblob(16))) WHERE vmid = NEW.vmid; END;
  CREATE TRIGGER IF NOT EXISTS vms_identity_assignment_change AFTER UPDATE OF user_id, type, guest_uid, guest_rtime ON vms
  WHEN NEW.user_id IS NOT OLD.user_id OR NEW.type IS NOT OLD.type OR NEW.guest_uid IS NOT OLD.guest_uid OR NEW.guest_rtime IS NOT OLD.guest_rtime
  BEGIN UPDATE vms SET assignment_token = lower(hex(randomblob(16))) WHERE vmid = NEW.vmid; END;
`);

// Templates customers may create servers from
db.exec(`
  CREATE TABLE IF NOT EXISTS templates (
    vmid     INTEGER PRIMARY KEY,
    label    TEXT NOT NULL,
    storage  TEXT,               -- target storage for the full clone; NULL = template's storage
    ci_user  TEXT,               -- suggested login user
    ipconfig TEXT NOT NULL DEFAULT 'ip=dhcp'
  );
`);

// How a template is prepared after cloning: cloud-init (Linux) or guest agent (Windows)
addColumn('templates', 'setup', "TEXT NOT NULL DEFAULT 'cloudinit'");
// Human-readable step shown to the customer while a server is being set up
addColumn('vms', 'progress', 'TEXT');

// One private network (SDN VNet + /24) per customer. If a customer is deleted the
// row stays (user_id NULL) so the subnet isn't handed out again while servers use it.
db.exec(`
  CREATE TABLE IF NOT EXISTS networks (
    vnet       TEXT PRIMARY KEY,
    user_id    INTEGER UNIQUE REFERENCES users(id) ON DELETE SET NULL,
    idx        INTEGER UNIQUE NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// VPN devices. Only the public key is stored; the private key is shown once.
db.exec(`
  CREATE TABLE IF NOT EXISTS vpn_devices (
    id         INTEGER PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    public_key TEXT UNIQUE NOT NULL,
    host       INTEGER NOT NULL,     -- last octet of the device address
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (user_id, host)
  );
`);

// Tailscale on customer servers (the customer's own tailnet). No keys stored.
db.exec(`
  CREATE TABLE IF NOT EXISTS tailscale (
    vmid       INTEGER PRIMARY KEY REFERENCES vms(vmid) ON DELETE CASCADE,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    mode       TEXT NOT NULL CHECK (mode IN ('server', 'gateway')),
    state      TEXT NOT NULL,          -- installing | connected | failed | disconnecting
    progress   TEXT,
    error      TEXT,
    hostname   TEXT,
    ts_ip      TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// Two-factor authentication (TOTP). Secrets encrypted, recovery codes hashed.
addColumn('users', 'totp_secret', 'TEXT');
addColumn('users', 'totp_pending', 'TEXT');           // during enrolment, until confirmed
addColumn('users', 'totp_enabled', 'INTEGER NOT NULL DEFAULT 0');
addColumn('users', 'totp_required', 'INTEGER NOT NULL DEFAULT 0');
addColumn('users', 'totp_last_step', 'INTEGER');      // last used time step (no replay)
addColumn('users', 'recovery_codes', 'TEXT');         // JSON array of SHA-256 hashes

// Single sign-on: the account is linked to the provider's stable identity
// (issuer + subject), not to the email address, which can change.
addColumn('users', 'oidc_issuer', 'TEXT');
addColumn('users', 'oidc_subject', 'TEXT');
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS users_oidc_identity
  ON users (oidc_issuer, oidc_subject) WHERE oidc_subject IS NOT NULL`);

// Deleting a customer is a background job (servers, VPN, network, then the account)
addColumn('users', 'deleting', 'INTEGER NOT NULL DEFAULT 0');
addColumn('users', 'deletion_error', 'TEXT');

// Proxmox OS type of each server (e.g. "win11", "l26"), remembered so lists and
// the network map can show the right OS glyph without reading every config.
addColumn('vms', 'ostype', 'TEXT');

// Settings changed in the admin interface (e.g. email), as JSON per key
db.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// Invitations: the user sets their own password through a one-time link.
// Only a SHA-256 hash of the token is stored.
addColumn('users', 'password_set', 'INTEGER NOT NULL DEFAULT 1');
addColumn('users', 'invite_token_hash', 'TEXT');
addColumn('users', 'invite_expires', 'TEXT');
addColumn('users', 'invited_at', 'TEXT');

// Passkeys (WebAuthn). The public key is stored, never a secret. The user handle
// stored in passkeys is a random value per account, not the email address.
addColumn('users', 'webauthn_user_id', 'TEXT');
db.exec(`
  CREATE TABLE IF NOT EXISTS passkeys (
    id           TEXT PRIMARY KEY,                 -- credential ID (base64url)
    user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    rp_id        TEXT NOT NULL,                    -- domain it belongs to
    public_key   TEXT NOT NULL,                    -- COSE public key (base64url)
    counter      INTEGER NOT NULL DEFAULT 0,
    transports   TEXT,                             -- JSON array
    device_type  TEXT,                             -- singleDevice | multiDevice (synced)
    backed_up    INTEGER NOT NULL DEFAULT 0,
    name         TEXT NOT NULL,
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    last_used_at TEXT
  );
  CREATE INDEX IF NOT EXISTS passkeys_user ON passkeys(user_id);
`);

// Server-side sessions. A signed-in token carries a session id and the
// account's security version; the row must exist and match, so logout and
// credential changes (password, 2FA, role, SSO/passkey changes) take effect
// immediately. Tokens issued before this table have no metadata and are
// refused (fail closed).
addColumn('users', 'security_version', 'INTEGER NOT NULL DEFAULT 1');
db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    id               TEXT PRIMARY KEY,
    user_id          INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    scope            TEXT NOT NULL,                 -- customer | admin
    security_version INTEGER NOT NULL,
    expires_at       INTEGER NOT NULL,              -- Unix seconds
    created_at       TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);

  -- Anonymous sign-in challenges do not identify their account at issuance.
  -- Invalidate them on any account security change, including account creation.
  CREATE TABLE IF NOT EXISTS auth_epoch (id INTEGER PRIMARY KEY CHECK (id = 1), value INTEGER NOT NULL);
  INSERT OR IGNORE INTO auth_epoch (id, value) VALUES (1, 0);
  CREATE TABLE IF NOT EXISTS auth_transactions (
    id TEXT PRIMARY KEY, scope TEXT NOT NULL, expires_at INTEGER NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS auth_epoch_user_insert AFTER INSERT ON users BEGIN
    UPDATE auth_epoch SET value = value + 1 WHERE id = 1;
  END;
  CREATE TRIGGER IF NOT EXISTS auth_epoch_user_delete AFTER DELETE ON users BEGIN
    UPDATE auth_epoch SET value = value + 1 WHERE id = 1;
  END;
  CREATE TRIGGER IF NOT EXISTS auth_security_changed AFTER UPDATE OF security_version ON users
  WHEN NEW.security_version != OLD.security_version BEGIN
    UPDATE auth_epoch SET value = value + 1 WHERE id = 1;
    DELETE FROM sessions WHERE user_id = NEW.id;
    UPDATE users SET totp_pending = NULL, invite_token_hash = NULL, invite_expires = NULL WHERE id = NEW.id;
  END;
  CREATE TRIGGER IF NOT EXISTS auth_passkey_deleted AFTER DELETE ON passkeys BEGIN
    UPDATE users SET security_version = security_version + 1 WHERE id = OLD.user_id;
  END;
  CREATE TRIGGER IF NOT EXISTS auth_passkey_added AFTER INSERT ON passkeys BEGIN
    UPDATE users SET security_version = security_version + 1 WHERE id = NEW.user_id;
  END;
`);

// Personal access tokens for MCP clients. Only the SHA-256 hash is stored;
// the token itself is shown once when it is created. Tokens are always
// read-only or write-scoped and have a bounded expiry.
db.exec(`
  CREATE TABLE IF NOT EXISTS mcp_tokens (
    id           INTEGER PRIMARY KEY,
    user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    token_hash   TEXT UNIQUE NOT NULL,
    token_prefix TEXT NOT NULL,
    scope        TEXT NOT NULL DEFAULT 'read' CHECK (scope IN ('read', 'write')),
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at   TEXT NOT NULL,
    last_used_at TEXT
  );
  CREATE INDEX IF NOT EXISTS mcp_tokens_user ON mcp_tokens(user_id);
`);
// Legacy tokens had unrestricted access and no expiration. Revoke them rather
// than silently granting a new scope or extending their lifetime. Re-running
// this is safe if a migration was interrupted between the ALTER statements.
addColumn('mcp_tokens', 'scope', "TEXT NOT NULL DEFAULT 'read'");
addColumn('mcp_tokens', 'expires_at', 'TEXT');
db.exec("DELETE FROM mcp_tokens WHERE expires_at IS NULL OR datetime(expires_at) IS NULL OR datetime(expires_at) <= datetime('now')");
db.exec(`
  CREATE TRIGGER IF NOT EXISTS revoke_mcp_on_security_change AFTER UPDATE OF security_version ON users
  WHEN NEW.security_version != OLD.security_version BEGIN
    DELETE FROM mcp_tokens WHERE user_id = NEW.id;
  END;
`);

// Expiry (opt-in per customer): servers are reminded, stopped at expiry, kept for
// a grace period, then deleted (customer-created servers only).
addColumn('users', 'expiry_mode', 'TEXT');                 // NULL | after_creation | fixed_date
addColumn('users', 'expiry_days', 'INTEGER');              // for after_creation
addColumn('users', 'expiry_date', 'TEXT');                 // YYYY-MM-DD, for fixed_date
addColumn('users', 'expiry_self_extend', 'INTEGER NOT NULL DEFAULT 0');
addColumn('vms', 'expires_at', 'TEXT');                    // ISO time, NULL = never
addColumn('vms', 'expiry_set_at', 'TEXT');                 // when the date was set (for reminders)
addColumn('vms', 'expiry_manual', 'INTEGER NOT NULL DEFAULT 0'); // set by hand, not by the customer rule
addColumn('vms', 'expired_at', 'TEXT');                    // stopped by expiry; grace period runs from here
addColumn('vms', 'expiry_notified', 'TEXT');               // JSON: emails already sent
addColumn('vms', 'self_extended', 'INTEGER NOT NULL DEFAULT 0');

// Windows updates started through the panel (one row per run)
db.exec(`
  CREATE TABLE IF NOT EXISTS winupdates (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    vmid         INTEGER NOT NULL REFERENCES vms(vmid) ON DELETE CASCADE,
    user_id      INTEGER NOT NULL,
    run_id       TEXT NOT NULL,
    scope        TEXT NOT NULL,
    auto_restart INTEGER NOT NULL DEFAULT 1,
    snapshot     TEXT,
    state        TEXT NOT NULL,
    status_json  TEXT,
    error        TEXT,
    started_at   TEXT NOT NULL DEFAULT (datetime('now')),
    finished_at  TEXT
  );
  CREATE INDEX IF NOT EXISTS winupdates_vm ON winupdates(vmid);
`);
addColumn('winupdates', 'guest_uid', 'TEXT');
addColumn('winupdates', 'guest_rtime', 'INTEGER');
addColumn('winupdates', 'assignment_token', 'TEXT');

// Backups (Proxmox Backup Server through the Proxmox VE API).
// Keep the assignment date for existing records. A backup is authorized by the
// exact assignment token instead of the date.
addColumn('vms', 'assigned_at', 'TEXT');
addColumn('users', 'max_backups', 'INTEGER');               // per server; NULL = default from the settings
db.exec(`
  UPDATE vms SET assigned_at = COALESCE(
    (SELECT strftime('%Y-%m-%dT%H:%M:%SZ', MAX(a.created_at)) FROM audit_log a
      WHERE a.vmid = vms.vmid AND a.action IN ('server_create_started', 'admin_vm_assign')),
    strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
  WHERE assigned_at IS NULL;
  CREATE TRIGGER IF NOT EXISTS vms_assigned_on_insert AFTER INSERT ON vms WHEN NEW.assigned_at IS NULL
  BEGIN UPDATE vms SET assigned_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE vmid = NEW.vmid; END;
  CREATE TRIGGER IF NOT EXISTS vms_assigned_on_owner AFTER UPDATE OF user_id ON vms WHEN NEW.user_id IS NOT OLD.user_id
  BEGIN UPDATE vms SET assigned_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE vmid = NEW.vmid; END;

  -- Backups made through the panel (customers may delete these; schedules rotate them)
  CREATE TABLE IF NOT EXISTS backups (
    volid         TEXT PRIMARY KEY,              -- e.g. pbs:backup/vm/101/2026-10-30T19:00:00Z
    vmid          INTEGER NOT NULL,
    user_id       INTEGER NOT NULL,
    storage       TEXT NOT NULL,
    kind          TEXT NOT NULL,                 -- manual | scheduled | before-restore
    created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    assignment_token TEXT,                       -- vms.assignment_token when recorded (NULL = untrusted/legacy)
    provenance    TEXT,                          -- panel-job-v1 | NULL
    marker        TEXT,                          -- CSPRNG marker embedded in the backup notes
    ctime         INTEGER,                       -- volume ctime when recorded (fingerprint)
    size          INTEGER                        -- volume size when recorded (fingerprint)
  );
  CREATE INDEX IF NOT EXISTS backups_vm ON backups(vmid);

  -- Backup and restore runs (queued, run in the background, resumed after a restart)
  CREATE TABLE IF NOT EXISTS backup_jobs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    vmid        INTEGER NOT NULL,
    user_id     INTEGER NOT NULL,
    action      TEXT NOT NULL,                   -- backup | restore
    kind        TEXT,                            -- for backups: manual | scheduled
    options     TEXT,                            -- JSON (restore: volid, backupFirst, start)
    state       TEXT NOT NULL,                   -- queued | running | done | failed
    step        TEXT,                            -- shown to the customer
    upid        TEXT,
    node        TEXT,
    volid       TEXT,
    marker      TEXT,                            -- CSPRNG job marker for panel-created backup provenance
    error       TEXT,
    started_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    finished_at TEXT,
     lifecycle_id  TEXT                           -- vms.lifecycle_id when the job was queued
  );
  CREATE INDEX IF NOT EXISTS backup_jobs_vm ON backup_jobs(vmid);

  -- Automatic backups per server (times in UTC; the browser converts)
  CREATE TABLE IF NOT EXISTS backup_schedules (
    vmid        INTEGER PRIMARY KEY REFERENCES vms(vmid) ON DELETE CASCADE,
    user_id     INTEGER NOT NULL,
    frequency   TEXT NOT NULL,                   -- daily | weekly
    weekday     INTEGER,                         -- 0 = Sunday (UTC), weekly only
    hour        INTEGER NOT NULL,
    minute      INTEGER NOT NULL,
    keep        INTEGER NOT NULL,
    next_run_at TEXT NOT NULL,
    last_run_at TEXT,
    last_error  TEXT
  );
`);
// Old queued jobs have no trustworthy guest binding and must not resume.
addColumn('backup_jobs', 'guest_uid', 'TEXT');
addColumn('backup_jobs', 'guest_rtime', 'INTEGER');
addColumn('backup_jobs', 'assignment_token', 'TEXT');

// Existing backups tables from older releases need the provenance columns.
addColumn('backups', 'assignment_token', 'TEXT');
addColumn('backups', 'provenance', 'TEXT');
addColumn('backups', 'marker', 'TEXT');
addColumn('backups', 'ctime', 'INTEGER');
addColumn('backups', 'size', 'INTEGER');
addColumn('backup_jobs', 'marker', 'TEXT');
// The assignment token changes with ownership or guest identity. A job also
// records a lifecycle ID, which changes even if the guest just leaves ready state.
addColumn('vms', 'lifecycle_id', 'TEXT');
addColumn('backup_jobs', 'lifecycle_id', 'TEXT');
addColumn('backup_jobs', 'storage', 'TEXT');
addColumn('backup_schedules', 'assignment_token', 'TEXT');
// An old schedule cannot prove that the owner has not changed away and back.
db.exec(`
  DELETE FROM backup_schedules WHERE assignment_token IS NULL;
  UPDATE vms SET lifecycle_id = lower(hex(randomblob(16))) WHERE lifecycle_id IS NULL;

  -- Barriers survive restarts; a task ID allows startup to follow the task.
  CREATE TABLE IF NOT EXISTS guest_operation_leases (
    vmid INTEGER PRIMARY KEY, node TEXT, upid TEXT
  );

  CREATE TRIGGER IF NOT EXISTS vms_lifecycle_on_insert AFTER INSERT ON vms WHEN NEW.lifecycle_id IS NULL
  BEGIN UPDATE vms SET lifecycle_id = lower(hex(randomblob(16))) WHERE vmid = NEW.vmid; END;
  CREATE TRIGGER IF NOT EXISTS vms_lifecycle_on_state AFTER UPDATE OF state ON vms
  WHEN NEW.state IS NOT OLD.state
  BEGIN UPDATE vms SET lifecycle_id = lower(hex(randomblob(16))) WHERE vmid = NEW.vmid; END;
`);

// Container images (LXC templates, e.g. local:vztmpl/debian-13-standard_….tar.zst)
// customers can create containers from. A file on a node-local storage exists
// per node, so the node is part of the key.
db.exec(`
  CREATE TABLE IF NOT EXISTS ct_templates (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    volid       TEXT NOT NULL,
    node        TEXT NOT NULL,
    label       TEXT NOT NULL,
    storage     TEXT NOT NULL,                  -- where the container's disk is created
    min_disk_gb INTEGER NOT NULL DEFAULT 4,
    bridge      TEXT NOT NULL DEFAULT 'vmbr0',  -- used when customer networks are off
    nesting     INTEGER NOT NULL DEFAULT 1,     -- needed by systemd in current distributions
    UNIQUE (volid, node)
  );
`);

// Only the server should recover interrupted work. Maintenance commands also open
// this database and may run while the server still owns these jobs.
export function recoverInterruptedWork() {
  db.exec(`
    UPDATE vms SET state = 'failed', error = 'Setup was interrupted because the panel restarted'
    WHERE state = 'creating';
    UPDATE vms SET state = 'ready' WHERE state = 'deleting';
    UPDATE tailscale SET state = 'failed', error = 'Interrupted because the panel restarted. Try again.'
    WHERE state IN ('installing', 'disconnecting');
    UPDATE users SET deletion_error = 'Interrupted because the panel restarted. Retry to continue.'
    WHERE deleting = 1 AND deletion_error IS NULL;
  `);
}

const insertAudit = db.prepare(
  'INSERT INTO audit_log (user_id, vmid, action, detail, ip) VALUES (?, ?, ?, ?, ?)'
);

/** `req` may be a Fastify request or any { account: { id }, ip } object. */
export function audit(req, vmid, action, detail = null) {
  insertAudit.run(
    req.account?.id ?? null,
    vmid ?? null,
    action,
    detail ? JSON.stringify(detail) : null,
    req.ip
  );
}
