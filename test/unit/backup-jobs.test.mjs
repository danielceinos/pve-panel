import '../support/unit-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../../src/db.js';
import { pve } from '../../src/pve.js';
process.env.BACKUP_TICK_SECONDS = '1';
const { backupInfo, startBackup, startBackupScheduler, assertNoBackupRestore, beginGuestOperation } = await import('../../src/backups.js');

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
const uid = 'a'.repeat(20);
async function until(fn) {
  for (let i = 0; i < 200; i += 1) { const result = fn(); if (result) return result; await tick(); }
  throw new Error('Timed out waiting for job');
}

test('jobs require the same assignment, lifecycle, access and a free server after restart', async () => {
  db.prepare("INSERT INTO users (id, email, password_hash) VALUES (1, 'a@example.com', 'x'), (2, 'b@example.com', 'x'), (3, 'c@example.com', 'x')").run();
  db.prepare("INSERT INTO settings (key, value) VALUES ('backups', ?)").run(JSON.stringify({ enabled: true, storage: 'pbs', schedules: true }));
  for (const vmid of [101, 102, 103, 104, 105, 106, 107, 108, 109, 110]) {
    db.prepare('INSERT INTO vms (vmid, user_id, guest_uid, guest_rtime) VALUES (?, 1, ?, ?)').run(vmid, uid, vmid);
  }
  db.prepare('UPDATE vms SET user_id = 2 WHERE vmid = 107').run();
  db.prepare('UPDATE vms SET user_id = 3 WHERE vmid = 108').run();
  const row = (vmid) => db.prepare('SELECT * FROM vms WHERE vmid = ?').get(vmid);
  const job = (vmid, overrides = {}) => {
    const r = row(vmid);
    return Number(db.prepare(`INSERT INTO backup_jobs (vmid, user_id, action, kind, state, assignment_token, lifecycle_id, storage, upid, node, step, guest_uid, guest_rtime)
      VALUES (?, ?, 'backup', 'manual', ?, ?, ?, 'pbs', ?, 'node1', ?, ?, ?)`).run(vmid, r.user_id, overrides.state ?? 'queued',
      overrides.legacy ? null : r.assignment_token, overrides.legacy ? null : r.lifecycle_id,
      overrides.upid ?? null, overrides.step ?? null, r.guest_uid, r.guest_rtime).lastInsertRowid);
  };
  db.prepare(`INSERT INTO backup_schedules (vmid, user_id, frequency, hour, minute, keep, next_run_at, assignment_token)
    VALUES (109, 1, 'daily', 0, 0, 1, '2000-01-01T00:00:00.000Z', ?)`).run(row(109).assignment_token);
  db.prepare('UPDATE vms SET user_id = 2 WHERE vmid = 109').run();
  db.prepare('UPDATE vms SET user_id = 1 WHERE vmid = 109').run();
  const awayBack = job(101);
  const original = row(101).assignment_token;
  db.prepare('UPDATE vms SET user_id = 2 WHERE vmid = 101').run();
  db.prepare('UPDATE vms SET user_id = 1 WHERE vmid = 101').run();
  assert.notEqual(row(101).assignment_token, original);
  const lifecycle = job(102);
  db.prepare("UPDATE vms SET state = 'creating' WHERE vmid = 102").run();
  db.prepare("UPDATE vms SET state = 'ready' WHERE vmid = 102").run();
  const legacy = job(103, { legacy: true });
  const blocked = job(104);
  // Simulate an interrupted server operation; queued work must honor its lease.
  db.prepare('INSERT INTO guest_operation_leases (vmid) VALUES (104)').run();
  const running = job(105, { legacy: true, state: 'running', upid: 'UPID:node1:old', step: 'Backing up' });
  const valid = job(106);
  const deleting = job(107);
  const revoked = job(108);
  db.prepare('UPDATE users SET deleting = 1 WHERE id = 2').run();
  db.prepare('UPDATE users SET max_backups = 0 WHERE id = 3').run();
  let finishOld;
  const oldTask = new Promise((resolve) => { finishOld = resolve; });
  const posts = [];
  let notes;
  let releaseList;
  let holdList = false;
  pve.get = async (path, params) => {
    if (path.endsWith('/log')) return [{ t: "INFO: creating Proxmox Backup Server archive 'vm/106/test'" }];
    if (path.includes('/tasks/')) return path.includes('old') ? oldTask : { status: 'stopped', exitstatus: 'OK' };
    if (path === '/cluster/resources') return [101, 102, 103, 104, 105, 106, 110].map((vmid) => ({ vmid, node: 'node1', type: 'qemu', uid, rtime: vmid }));
    if (path.endsWith('/storage')) return [{ storage: 'pbs', type: 'pbs' }];
    if (path.endsWith('/content') && Number(params.vmid) === 110 && holdList) return new Promise((resolve) => { releaseList = resolve; });
    if (path.endsWith('/content')) return posts.includes(Number(params.vmid))
      ? [{ vmid: Number(params.vmid), volid: `pbs:backup/vm/${params.vmid}/test`, ctime: Math.floor(Date.now() / 1000), size: 1, notes }] : [];
    throw new Error(`Unexpected get ${path}`);
  };
  pve.post = async (path, params) => { posts.push(Number(params.vmid)); notes = params['notes-template']; return 'UPID:node1:new'; };
  startBackupScheduler({ info() {}, warn() {} });
  await until(() => [awayBack, lifecycle, legacy, blocked, valid, deleting, revoked].every((id) => ['done', 'failed'].includes(db.prepare('SELECT state FROM backup_jobs WHERE id = ?').get(id).state)));
  for (const id of [awayBack, lifecycle, legacy, blocked, deleting, revoked]) assert.equal(db.prepare('SELECT state FROM backup_jobs WHERE id = ?').get(id).state, 'failed');
  assert.equal(db.prepare('SELECT state FROM backup_jobs WHERE id = ?').get(valid).state, 'done');
  await until(() => !db.prepare('SELECT * FROM backup_schedules WHERE vmid = 109').get());
  assert.deepEqual(posts, [106]);
  assert.equal(db.prepare('SELECT state FROM backup_jobs WHERE id = ?').get(running).state, 'running');
  assert.throws(() => assertNoBackupRestore(105), { statusCode: 409 });
  finishOld({ status: 'stopped', exitstatus: 'OK' });
  await until(() => db.prepare('SELECT state FROM backup_jobs WHERE id = ?').get(running).state === 'failed');
  assert.equal((await backupInfo(row(101), { node: 'node1', type: 'qemu' })).job, null);
  holdList = true;
  const starting = startBackup({ account: { id: 1 }, ip: 'test' }, row(110), { node: 'node1', vmid: 110, type: 'qemu' });
  await until(() => releaseList);
  db.prepare('UPDATE vms SET user_id = 2 WHERE vmid = 110').run();
  db.prepare('UPDATE vms SET user_id = 1 WHERE vmid = 110').run();
  releaseList([]);
  await assert.rejects(starting, { statusCode: 404 });
  assert.deepEqual(posts, [106]);
  const release = beginGuestOperation(101);
  assert.throws(() => beginGuestOperation(101), { statusCode: 409 });
  release();
});
