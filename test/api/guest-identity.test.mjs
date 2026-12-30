import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { startStack } from '../support/stack.mjs';

let stack, admin, customer, db;
before(async () => {
  stack = await startStack({ env: { EXPIRY_CHECK_SECONDS: '0' } });
  admin = await stack.adminSession();
  customer = await stack.customerWith('identity@example.com', { limits: {} });
  db = new DatabaseSync(path.join(stack.dir, 'panel.db'));
  assert.equal((await admin.put('/api/admin/vms/101', { userId: customer.userId })).status, 200);
});
after(async () => { db?.close(); await stack?.stop(); });

test('assignment binds the live identity and permits normal use', async () => {
  const row = db.prepare('SELECT * FROM vms WHERE vmid = 101').get();
  assert.equal(row.guest_uid, stack.mock.vms.get(101).uid);
  assert.equal(row.guest_rtime, stack.mock.vms.get(101).rtime);
  assert.equal((await customer.get('/api/vms/101')).status, 200);
});

test('a different registration with the same uid is not the assigned server', async () => {
  const vm = stack.mock.vms.get(101);
  vm.rtime += 1000;
  assert.deepEqual((await customer.get('/api/vms')).json, []);
  for (const [method, url, body] of [
    ['get', '/api/vms/101'], ['post', '/api/vms/101/power/start'],
    ['post', '/api/vms/101/console'], ['get', '/api/vms/101/tailscale'],
    ['get', '/api/vms/101/updates'], ['get', '/api/vms/101/uploads'], ['post', '/api/vms/101/resize', { cores: 4 }],
    ['post', '/api/vms/101/reinstall', { templateId: 9000 }], ['del', '/api/vms/101'],
  ]) assert.equal((await customer[method](url, body)).status, 404, url);
  assert.equal((await admin.post('/api/admin/vms/101/power/start')).status, 404);
  assert.equal((await admin.del('/api/admin/vms/101/server')).status, 404);
  assert.equal(stack.mock.destroyed.length, 0);
  assert.equal(vm.status, 'stopped');
  db.prepare("UPDATE vms SET expires_at = '2000-01-01T00:00:00Z' WHERE vmid = 101").run();
  const expiry = (await admin.post('/api/admin/expiry/run')).json;
  assert.equal(expiry.stopped.length, 0);
  assert.ok(expiry.errors.length);
  assert.equal(vm.status, 'stopped');
});

test('an explicit admin assignment binds the new registration', async () => {
  assert.equal((await admin.put('/api/admin/vms/101', { userId: customer.userId })).status, 200);
  assert.equal((await customer.get('/api/vms/101')).status, 200);
  assert.equal(db.prepare('SELECT expires_at FROM vms WHERE vmid = 101').get().expires_at, null);
});

test('legacy assignments and missing metadata fail closed', async () => {
  const vm = stack.mock.vms.get(101);
  const uid = vm.uid;
  delete vm.uid;
  assert.equal((await customer.get('/api/vms/101')).status, 404);
  assert.equal((await admin.put('/api/admin/vms/101', { userId: customer.userId })).status, 409);
  assert.equal(db.prepare('SELECT guest_uid FROM vms WHERE vmid = 101').get().guest_uid, uid);
  vm.uid = uid;
  db.prepare('UPDATE vms SET guest_uid = NULL, guest_rtime = NULL WHERE vmid = 101').run();
  assert.deepEqual((await customer.get('/api/vms')).json, []);
  assert.equal((await customer.get('/api/vms/101')).status, 404);
  delete vm.uid;
  assert.equal((await admin.put('/api/admin/vms/101', { userId: customer.userId })).status, 409);
  vm.uid = uid;
  assert.equal((await admin.put('/api/admin/vms/101', { userId: customer.userId })).status, 200);
  assert.equal((await customer.get('/api/vms/101')).status, 200);
});

test('assignment token changes on ownership changes, but not a rename', async () => {
  const token = () => db.prepare('SELECT assignment_token FROM vms WHERE vmid = 101').get().assignment_token;
  const first = token();
  assert.equal((await admin.put('/api/admin/vms/101', { userId: customer.userId, label: 'New name' })).status, 200);
  assert.equal(token(), first);
  const other = await stack.customerWith('another-identity@example.com');
  assert.equal((await admin.put('/api/admin/vms/101', { userId: other.userId })).status, 200);
  const second = token();
  assert.notEqual(second, first);
  assert.equal((await admin.put('/api/admin/vms/101', { userId: customer.userId })).status, 200);
  assert.notEqual(token(), first);
  assert.notEqual(token(), second);
  assert.equal((await customer.get('/api/vms/101')).status, 200);
});

test('a newly verified registration does not inherit panel backup records', async () => {
  await admin.put('/api/admin/settings/backups', { enabled: true, storage: 'pbs' });
  const ctime = Math.floor(Date.now() / 1000) - 60;
  const volid = 'pbs:backup/vm/101/old';
  stack.mock.backups.set(volid, { volid, vmid: 101, storage: 'pbs', ctime, cfg: {}, fwRules: [], fwOptions: {} });
  db.prepare("INSERT INTO backups (volid, vmid, user_id, storage, kind) VALUES (?, 101, ?, 'pbs', 'manual')").run(volid, customer.userId);
  stack.mock.vms.get(101).rtime += 1000;
  assert.equal((await admin.put('/api/admin/vms/101', { userId: customer.userId })).status, 200);
  assert.equal(db.prepare('SELECT assignment_token FROM backups WHERE volid = ?').get(volid).assignment_token, null);
  assert.deepEqual((await customer.get('/api/vms/101/backups')).json.backups, []);
  assert.ok(stack.mock.backups.has(volid), 'the backup itself is not deleted');
});

test('the assignment CLI binds the live guest identity', async () => {
  await promisify(execFile)(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/assign-vm.js', '102', 'identity@example.com'], {
    cwd: process.cwd(),
    env: { ...process.env, DOTENV_CONFIG_PATH: path.join(stack.dir, 'no-such.env'), DB_PATH: path.join(stack.dir, 'panel.db'),
      NODE_ENV: 'test', PVE_ALLOW_INSECURE: 'true', JWT_SECRET: 'test-secret-test-secret-test-secret', PVE_URL: stack.mock.url,
      PVE_TOKEN_ID: 'panel@pve!panel', PVE_TOKEN_SECRET: 'x' },
  });
  const row = db.prepare('SELECT * FROM vms WHERE vmid = 102').get();
  assert.equal(row.guest_uid, stack.mock.vms.get(102).uid);
  assert.equal(row.guest_rtime, stack.mock.vms.get(102).rtime);
  assert.equal((await customer.get('/api/vms/102')).status, 200);
});
