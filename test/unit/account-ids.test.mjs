// Account ids must never be reused, including on databases created by older
// versions that used a plain INTEGER PRIMARY KEY.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const dbModule = pathToFileURL(path.join(root, 'src', 'db.js')).href;

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pve-panel-account-ids-'));
}

function panelCommand(dbPath, body) {
  const code = `const { db } = await import(${JSON.stringify(dbModule)});\n${body}`;
  return [[
    '--disable-warning=ExperimentalWarning', '--input-type=module', '-e', code,
  ], {
    cwd: root,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      DOTENV_CONFIG_PATH: path.join(path.dirname(dbPath), 'no-such.env'),
      JWT_SECRET: 'unit-test-secret-unit-test-secret',
      PVE_URL: 'https://127.0.0.1:9',
      PVE_TOKEN_ID: 'panel@pve!panel',
      PVE_TOKEN_SECRET: 'x',
      DB_PATH: dbPath,
      UPDATE_CHECK: 'false',
    },
  }];
}

function runPanel(dbPath, body) {
  const result = spawnSync(process.execPath, ...panelCommand(dbPath, body));
  if (result.status !== 0) {
    throw new Error(`panel child failed (${result.status}):\n${result.stdout}\n${result.stderr}`);
  }
  return result.stdout.trim();
}

function runPanelAsync(dbPath, body) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ...panelCommand(dbPath, body));
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data) => { stdout += data; });
    child.stderr.on('data', (data) => { stderr += data; });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve(stdout.trim())
      : reject(new Error(`panel child failed (${code}):\n${stdout}\n${stderr}`)));
  });
}

const LEGACY_USERS = `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    email TEXT UNIQUE NOT NULL COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    is_admin INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    can_create INTEGER NOT NULL DEFAULT 0,
    max_servers INTEGER NOT NULL DEFAULT 0,
    max_cores INTEGER NOT NULL DEFAULT 0,
    max_memory_mb INTEGER NOT NULL DEFAULT 0,
    max_disk_gb INTEGER NOT NULL DEFAULT 0,
    totp_secret TEXT,
    totp_pending TEXT,
    totp_enabled INTEGER NOT NULL DEFAULT 0,
    totp_required INTEGER NOT NULL DEFAULT 0,
    totp_last_step INTEGER,
    recovery_codes TEXT,
    oidc_issuer TEXT,
    oidc_subject TEXT,
    deleting INTEGER NOT NULL DEFAULT 0,
    deletion_error TEXT,
    password_set INTEGER NOT NULL DEFAULT 1,
    invite_token_hash TEXT,
    invite_expires TEXT,
    invited_at TEXT,
    webauthn_user_id TEXT,
    expiry_mode TEXT,
    expiry_days INTEGER,
    expiry_date TEXT,
    expiry_self_extend INTEGER NOT NULL DEFAULT 0,
    max_backups INTEGER
  );
`;

test('new databases allocate increasing ids and never reuse a deleted last account', () => {
  const dir = tempDir();
  try {
    const dbPath = path.join(dir, 'panel.db');
    const out = runPanel(dbPath, `
      const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'").get().sql;
      const add = (email) => Number(db.prepare(
        "INSERT INTO users (email, password_hash) VALUES (?, 'h')").run(email).lastInsertRowid);
      const a = add('a@example.com');
      const b = add('b@example.com');
      db.prepare('INSERT INTO vms (vmid, user_id, type) VALUES (101, ?, ?)').run(a, 'qemu');
      db.prepare('INSERT INTO passkeys (id, user_id, rp_id, public_key, name) VALUES (?, ?, ?, ?, ?)')
        .run('cred-a', a, 'example.com', 'pk', 'Laptop');
      db.prepare('DELETE FROM users WHERE id = ?').run(b);
      const c = add('c@example.com');
      db.prepare('DELETE FROM users WHERE id = ?').run(c);
      const d = add('d@example.com');
      const fk = db.prepare('PRAGMA foreign_keys').get().foreign_keys;
      const check = db.prepare('PRAGMA foreign_key_check').all();
      const vms = db.prepare('SELECT vmid, user_id FROM vms').all();
      const passkeys = db.prepare('SELECT id, user_id FROM passkeys').all();
      console.log(JSON.stringify({ sql, ids: [a, b, c, d], fk, check, vms, passkeys }));
    `);
    const r = JSON.parse(out);
    assert.match(r.sql, /\bAUTOINCREMENT\b/i);
    assert.deepEqual(r.ids, [1, 2, 3, 4]);
    assert.equal(r.fk, 1);
    assert.deepEqual(r.check, []);
    assert.deepEqual(r.vms, [{ vmid: 101, user_id: 1 }]);
    assert.deepEqual(r.passkeys, [{ id: 'cred-a', user_id: 1 }]);

    // Reopening the database keeps the high-water mark across restarts.
    const next = JSON.parse(runPanel(dbPath, `
      const id = Number(db.prepare(
        "INSERT INTO users (email, password_hash) VALUES ('e@example.com', 'h')").run().lastInsertRowid);
      console.log(JSON.stringify({ id }));
    `));
    assert.equal(next.id, 5);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy databases are migrated preserving rows, keys and historic ids', () => {
  const dir = tempDir();
  try {
    const dbPath = path.join(dir, 'panel.db');
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      PRAGMA foreign_keys = ON;
      ${LEGACY_USERS}
      ALTER TABLE users ADD COLUMN custom_label TEXT NOT NULL DEFAULT 'AUTOINCREMENT' CHECK (length(custom_label) > 0);
      ALTER TABLE users ADD COLUMN custom_upper TEXT GENERATED ALWAYS AS (upper(custom_label)) VIRTUAL;
      CREATE UNIQUE INDEX custom_label_unique ON users(custom_label) WHERE custom_label != 'AUTOINCREMENT';
      CREATE VIEW custom_users AS SELECT id, custom_label FROM users;
      CREATE TABLE user_changes (user_id INTEGER, label TEXT);
      CREATE TRIGGER custom_label_change AFTER UPDATE OF custom_label ON users
        BEGIN INSERT INTO user_changes (user_id, label) VALUES (NEW.id, NEW.custom_label); END;
      CREATE UNIQUE INDEX users_oidc_identity
        ON users (oidc_issuer, oidc_subject) WHERE oidc_subject IS NOT NULL;
      CREATE TABLE vms (
        vmid INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        type TEXT NOT NULL DEFAULT 'qemu',
        label TEXT
      );
      CREATE TABLE audit_log (
        id INTEGER PRIMARY KEY,
        user_id INTEGER,
        vmid INTEGER,
        action TEXT NOT NULL,
        detail TEXT,
        ip TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE passkeys (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        rp_id TEXT NOT NULL,
        public_key TEXT NOT NULL,
        counter INTEGER NOT NULL DEFAULT 0,
        transports TEXT,
        device_type TEXT,
        backed_up INTEGER NOT NULL DEFAULT 0,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        last_used_at TEXT
      );
      CREATE TABLE mcp_tokens (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        token_hash TEXT UNIQUE NOT NULL,
        token_prefix TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        last_used_at TEXT
      );
      CREATE TABLE backups (
        volid TEXT PRIMARY KEY,
        vmid INTEGER NOT NULL,
        user_id INTEGER NOT NULL,
        storage TEXT NOT NULL,
        kind TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
      );
      CREATE TABLE legacy_events (user_id INTEGER, note TEXT);

      INSERT INTO users (id, email, password_hash, is_admin, can_create, max_servers,
                         totp_secret, oidc_issuer, oidc_subject, expiry_mode, expiry_days, max_backups)
        VALUES (1, 'one@example.com', 'hash-one', 0, 1, 7,
                'totp-secret', 'https://id.example.com', 'subject-one', 'fixed_date', 30, 4),
               (2, 'two@example.com', 'hash-two', 1, 0, 0,
                NULL, NULL, NULL, NULL, NULL, NULL);
      INSERT INTO vms (vmid, user_id, type, label) VALUES (101, 1, 'qemu', 'one'), (102, 2, 'lxc', 'two');
      INSERT INTO passkeys (id, user_id, rp_id, public_key, name)
        VALUES ('cred-one', 1, 'example.com', 'pub-one', 'Key');
      INSERT INTO mcp_tokens (id, user_id, name, token_hash, token_prefix)
        VALUES (1, 2, 'cli', 'hash-token', 'prefix');
      INSERT INTO audit_log (user_id, action) VALUES (7, 'admin_user_create');
      INSERT INTO backups (volid, vmid, user_id, storage, kind)
        VALUES ('pbs:backup/vm/101/a', 101, 9, 'pbs', 'manual');
      INSERT INTO legacy_events (user_id, note) VALUES (11, 'deleted account reference');
      UPDATE users SET custom_label = 'preserved' WHERE id = 1;
    `);
    legacy.close();

    const out = runPanel(dbPath, `
      const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'").get().sql;
      const users = db.prepare('SELECT id, email, password_hash, is_admin, can_create, max_servers, totp_secret, oidc_issuer, oidc_subject, expiry_mode, expiry_days, max_backups FROM users ORDER BY id').all();
      const vms = db.prepare('SELECT vmid, user_id, label FROM vms ORDER BY vmid').all();
      const passkeys = db.prepare('SELECT id, user_id FROM passkeys').all();
      const tokens = db.prepare('SELECT id, user_id FROM mcp_tokens').all();
      const audit = db.prepare('SELECT user_id, action FROM audit_log').all();
      const backups = db.prepare('SELECT volid, user_id FROM backups').all();
      const custom = db.prepare('SELECT custom_label, custom_upper FROM users WHERE id = 1').get();
      const view = db.prepare('SELECT id, custom_label FROM custom_users WHERE id = 1').get();
      const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'users' AND sql IS NOT NULL").all();
      const seqBefore = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'users'").get()?.seq ?? null;
      const id = Number(db.prepare(
        "INSERT INTO users (email, password_hash) VALUES ('new@example.com', 'hash-new')").run().lastInsertRowid);
      const fk = db.prepare('PRAGMA foreign_keys').get().foreign_keys;
      const check = db.prepare('PRAGMA foreign_key_check').all();
      let uniqueOk = false;
      try {
        db.prepare("UPDATE users SET oidc_issuer = 'https://id.example.com', oidc_subject = 'subject-one' WHERE id = 2").run();
      } catch (err) {
        uniqueOk = /UNIQUE/i.test(err.message);
      }
      db.prepare("UPDATE users SET custom_label = 'updated' WHERE id = 1").run();
      const changes = db.prepare('SELECT user_id, label FROM user_changes ORDER BY rowid').all();
      let customUniqueOk = false;
      try { db.prepare("UPDATE users SET custom_label = 'updated' WHERE id = 2").run(); }
      catch (err) { customUniqueOk = /UNIQUE/i.test(err.message); }
      console.log(JSON.stringify({ sql, users, vms, passkeys, tokens, audit, backups, custom, view, changes, customUniqueOk, indexes, seqBefore, id, fk, check, uniqueOk }));
    `);
    const r = JSON.parse(out);
    assert.match(r.sql, /\bAUTOINCREMENT\b/i);
    assert.deepEqual(r.users, [
      { id: 1, email: 'one@example.com', password_hash: 'hash-one', is_admin: 0, can_create: 1,
        max_servers: 7, totp_secret: 'totp-secret', oidc_issuer: 'https://id.example.com',
        oidc_subject: 'subject-one', expiry_mode: 'fixed_date', expiry_days: 30, max_backups: 4 },
      { id: 2, email: 'two@example.com', password_hash: 'hash-two', is_admin: 1, can_create: 0,
        max_servers: 0, totp_secret: null, oidc_issuer: null, oidc_subject: null,
        expiry_mode: null, expiry_days: null, max_backups: null },
    ]);
    assert.deepEqual(r.vms.map((v) => ({ vmid: v.vmid, user_id: v.user_id })), [
      { vmid: 101, user_id: 1 }, { vmid: 102, user_id: 2 },
    ]);
    assert.deepEqual(r.passkeys, [{ id: 'cred-one', user_id: 1 }]);
    assert.deepEqual(r.tokens, [], 'older non-expiring MCP tokens are revoked during migration');
    assert.deepEqual(r.audit, [{ user_id: 7, action: 'admin_user_create' }]);
    assert.deepEqual(r.backups, [{ volid: 'pbs:backup/vm/101/a', user_id: 9 }]);
    assert.deepEqual(r.custom, { custom_label: 'preserved', custom_upper: 'PRESERVED' });
    assert.deepEqual(r.view, { id: 1, custom_label: 'preserved' });
    assert.deepEqual(r.changes, [{ user_id: 1, label: 'preserved' }, { user_id: 1, label: 'updated' }]);
    assert.equal(r.customUniqueOk, true);
    assert.ok(r.indexes.some((i) => i.name === 'users_oidc_identity'));
    assert.equal(r.seqBefore, 11);
    assert.equal(r.id, 12);
    assert.equal(r.fk, 1);
    assert.deepEqual(r.check, []);
    assert.equal(r.uniqueOk, true);

    // A second start does not redo the migration and keeps allocating upward.
    const again = JSON.parse(runPanel(dbPath, `
      const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'").get().sql;
      db.prepare('DELETE FROM users WHERE id = 12').run();
      const id = Number(db.prepare(
        "INSERT INTO users (email, password_hash) VALUES ('next@example.com', 'h')").run().lastInsertRowid);
      const users = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
      const vms = db.prepare('SELECT COUNT(*) AS n FROM vms').get().n;
      console.log(JSON.stringify({ sql, id, users, vms }));
    `));
    assert.match(again.sql, /\bAUTOINCREMENT\b/i);
    assert.equal(again.id, 13);
    assert.equal(again.users, 3);
    assert.equal(again.vms, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unsupported schemas and a preexisting temporary table fail without discarding data', () => {
  const dir = tempDir();
  try {
    for (const kind of ['unsupported', 'collision']) {
      const dbPath = path.join(dir, `${kind}.db`);
      const legacy = new DatabaseSync(dbPath);
      if (kind === 'unsupported') {
        legacy.exec(`CREATE TABLE users (email TEXT UNIQUE, id INTEGER PRIMARY KEY, password_hash TEXT);
          INSERT INTO users VALUES ('keep@example.com', 8, 'hash');`);
      } else {
        legacy.exec(`${LEGACY_USERS}
          INSERT INTO users (id, email, password_hash) VALUES (8, 'keep@example.com', 'hash');
          CREATE TABLE users_new (note TEXT);
          INSERT INTO users_new VALUES ('keep me');`);
      }
      legacy.close();
      assert.throws(() => runPanel(dbPath, ''), kind === 'unsupported' ? /unsupported table schema/ : /already exists/);
      const inspect = new DatabaseSync(dbPath);
      assert.equal(inspect.prepare('SELECT email FROM users WHERE id = 8').get().email, 'keep@example.com');
      if (kind === 'collision') assert.equal(inspect.prepare('SELECT note FROM users_new').get().note, 'keep me');
      inspect.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('migration retains a known historic id above JavaScript safe integer range', () => {
  const dir = tempDir();
  try {
    const dbPath = path.join(dir, 'panel.db');
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`${LEGACY_USERS}
      INSERT INTO users (id, email, password_hash) VALUES (1, 'keep@example.com', 'hash');
      CREATE TABLE historic_events (user_id INTEGER);
      INSERT INTO historic_events VALUES (9007199254740993);`);
    legacy.close();
    const result = JSON.parse(runPanel(dbPath, `
      const before = db.prepare("SELECT CAST(seq AS TEXT) AS seq FROM sqlite_sequence WHERE name = 'users'").get().seq;
      db.exec("INSERT INTO users (email, password_hash) VALUES ('next@example.com', 'hash')");
      const next = db.prepare('SELECT CAST(last_insert_rowid() AS TEXT) AS id').get().id;
      console.log(JSON.stringify({ before, next }));
    `));
    assert.deepEqual(result, { before: '9007199254740993', next: '9007199254740994' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('migration also retains an existing users sequence above all remaining rows', () => {
  const dir = tempDir();
  try {
    const dbPath = path.join(dir, 'panel.db');
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`${LEGACY_USERS}
      INSERT INTO users (id, email, password_hash) VALUES (1, 'keep@example.com', 'hash');
      CREATE TABLE other_sequence (id INTEGER PRIMARY KEY AUTOINCREMENT);
      INSERT INTO sqlite_sequence (name, seq) VALUES ('users', 40);`);
    legacy.close();
    const result = JSON.parse(runPanel(dbPath, `
      const seq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'users'").get().seq;
      const id = Number(db.prepare("INSERT INTO users (email, password_hash) VALUES ('next@example.com', 'hash')").run().lastInsertRowid);
      console.log(JSON.stringify({ seq, id }));
    `));
    assert.deepEqual(result, { seq: 40, id: 41 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('concurrent starts serialize migration and keep the allocation sequence', async () => {
  const dir = tempDir();
  let lock;
  try {
    const dbPath = path.join(dir, 'panel.db');
    // Fill out all other tables first so the test isolates the users migration.
    runPanel(dbPath, `
      db.prepare("INSERT INTO users (email, password_hash) VALUES ('existing@example.com', 'hash')").run();
    `);
    lock = new DatabaseSync(dbPath);
    lock.exec('PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON;');
    const schema = lock.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'").get().sql;
    const legacySql = schema.replace(/^CREATE TABLE (?:"users"|users)/i, 'CREATE TABLE users_legacy')
      .replace(/\bAUTOINCREMENT\b/i, '');
    lock.exec(`BEGIN IMMEDIATE; ${legacySql}; INSERT INTO users_legacy SELECT * FROM users;
      DROP TABLE users; ALTER TABLE users_legacy RENAME TO users; COMMIT;`);

    lock.exec('BEGIN IMMEDIATE;');
    const children = ['first', 'second'].map((name) => runPanelAsync(dbPath, `
      const id = Number(db.prepare("INSERT INTO users (email, password_hash) VALUES ('${name}@example.com', 'hash')").run().lastInsertRowid);
      db.prepare('DELETE FROM users WHERE id = ?').run(id);
      console.log(JSON.stringify({ id }));
    `));
    // Both processes start while the write lock is held, then compete for it.
    await new Promise((resolve) => setTimeout(resolve, 200));
    lock.exec('COMMIT;');
    const ids = (await Promise.all(children)).map((out) => JSON.parse(out).id).sort((a, b) => a - b);
    assert.deepEqual(ids, [2, 3]);
    const after = JSON.parse(runPanel(dbPath, `
      const id = Number(db.prepare("INSERT INTO users (email, password_hash) VALUES ('after@example.com', 'hash')").run().lastInsertRowid);
      console.log(JSON.stringify({ id, check: db.prepare('PRAGMA foreign_key_check').all() }));
    `));
    assert.deepEqual(after, { id: 4, check: [] });
  } finally {
    lock?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('concurrent starts also finish the remaining migrations on an older database', async () => {
  const dir = tempDir();
  let lock;
  try {
    const dbPath = path.join(dir, 'panel.db');
    lock = new DatabaseSync(dbPath);
    lock.exec(`PRAGMA journal_mode = WAL;
      ${LEGACY_USERS}
      ALTER TABLE users ADD COLUMN custom_data TEXT;
      INSERT INTO users (id, email, password_hash, custom_data) VALUES (1, 'existing@example.com', 'hash', 'preserved');
      BEGIN IMMEDIATE;`);
    const children = ['first', 'second'].map((name) => runPanelAsync(dbPath, `
      const id = Number(db.prepare("INSERT INTO users (email, password_hash) VALUES ('${name}@example.com', 'hash')").run().lastInsertRowid);
      console.log(JSON.stringify({ id }));
    `));
    await new Promise((resolve) => setTimeout(resolve, 200));
    lock.exec('COMMIT;');
    const ids = (await Promise.all(children)).map((out) => JSON.parse(out).id).sort((a, b) => a - b);
    assert.deepEqual(ids, [2, 3]);
    const result = JSON.parse(runPanel(dbPath, `
      console.log(JSON.stringify({
        data: db.prepare('SELECT custom_data FROM users WHERE id = 1').get().custom_data,
        check: db.prepare('PRAGMA foreign_key_check').all(),
      }));
    `));
    assert.deepEqual(result, { data: 'preserved', check: [] });
  } finally {
    lock?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
