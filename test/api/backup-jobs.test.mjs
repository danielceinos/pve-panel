import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startStack, waitFor } from '../support/stack.mjs';

test('a restore holds the server against ownership, deletion, power and snapshot changes', { timeout: 60000 }, async () => {
  const stack = await startStack({ env: { SETUP_CHECK_HOURS: '0' } });
  const db = new DatabaseSync(path.join(stack.dir, 'panel.db'));
  try {
    const admin = await stack.adminSession();
    const owner = await stack.customerWith('owner@example.com', { limits: {} });
    const other = await stack.customerWith('other@example.com');
    await stack.offerTemplates();
    const provisioned = await owner.post('/api/vms', {
      hostname: 'backup-test', templateId: 9000, cores: 1, memoryMb: 1024, diskGb: 10,
      username: 'ops', password: 'a-long-test-password',
    });
    assert.equal(provisioned.status, 202, provisioned.text);
    const { vmid } = provisioned.json;
    const vm = `/api/vms/${vmid}`;
    const adminVm = `/api/admin/vms/${vmid}`;
    assert.equal((await stack.serverSettled(owner, vmid)).state, 'ready');
    assert.equal((await admin.put('/api/admin/settings/backups', { enabled: true, storage: 'pbs' })).status, 200);
    const created = await owner.post(`${vm}/backups`);
    assert.equal(created.status, 202, created.text);
    const backup = await waitFor(() => db.prepare("SELECT * FROM backup_jobs WHERE id = ? AND state = 'done'").get(created.json.id));
    const restored = await owner.post(`${vm}/backups/restore`, { id: backup.volid, backupFirst: false, start: false });
    assert.equal(restored.status, 202, restored.text);
    await waitFor(() => db.prepare("SELECT * FROM backup_jobs WHERE id = ? AND step = 'Restoring' AND upid IS NOT NULL").get(restored.json.id), { interval: 20 });
    const results = await Promise.all([
      admin.put(adminVm, { userId: other.userId }),
      admin.del(adminVm),
      admin.del(`${adminVm}/server`),
      admin.del(`/api/admin/users/${owner.userId}`),
      admin.post(`${adminVm}/power/start`),
      owner.post(`${vm}/power/start`),
      owner.del(vm),
      owner.post(`${vm}/reinstall`, { templateId: 9000, username: 'test', password: 'a-long-password' }),
      owner.post(`${vm}/resize`, { cores: 4 }),
      owner.post(`${vm}/snapshots`, { name: 'before' }),
      owner.post(`${vm}/snapshots/before/rollback`),
      owner.del(`${vm}/snapshots/before`),
    ]);
    assert.deepEqual(results.map((r) => r.status), Array(results.length).fill(409), results.map((r) => r.text).join('\n'));
    assert.equal(db.prepare('SELECT user_id FROM vms WHERE vmid = ?').get(vmid).user_id, owner.userId);
    assert.equal(db.prepare('SELECT deleting FROM users WHERE id = ?').get(owner.userId).deleting, 0);
    const done = await waitFor(() => db.prepare("SELECT * FROM backup_jobs WHERE id = ? AND state IN ('done','failed')").get(restored.json.id));
    assert.equal(done.state, 'done', done.error);
  } finally { db.close(); await stack.stop(); }
});
