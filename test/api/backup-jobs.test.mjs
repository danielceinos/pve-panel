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
    assert.equal((await admin.put('/api/admin/vms/101', { userId: owner.userId })).status, 200);
    db.prepare('UPDATE vms SET created_by_customer = 1 WHERE vmid = 101').run();
    assert.equal((await admin.put('/api/admin/settings/backups', { enabled: true, storage: 'pbs' })).status, 200);
    const created = await owner.post('/api/vms/101/backups');
    assert.equal(created.status, 202, created.text);
    const backup = await waitFor(() => db.prepare("SELECT * FROM backup_jobs WHERE id = ? AND state = 'done'").get(created.json.id));
    const restored = await owner.post('/api/vms/101/backups/restore', { id: backup.volid, backupFirst: false, start: false });
    assert.equal(restored.status, 202, restored.text);
    await waitFor(() => db.prepare("SELECT * FROM backup_jobs WHERE id = ? AND step = 'Restoring' AND upid IS NOT NULL").get(restored.json.id), { interval: 20 });
    const results = await Promise.all([
      admin.put('/api/admin/vms/101', { userId: other.userId }),
      admin.del('/api/admin/vms/101'),
      admin.del('/api/admin/vms/101/server'),
      admin.del(`/api/admin/users/${owner.userId}`),
      admin.post('/api/admin/vms/101/power/start'),
      owner.post('/api/vms/101/power/start'),
      owner.del('/api/vms/101'),
      owner.post('/api/vms/101/reinstall', { templateId: 9000, username: 'test', password: 'a-long-password' }),
      owner.post('/api/vms/101/resize', { cores: 4 }),
      owner.post('/api/vms/101/snapshots', { name: 'before' }),
      owner.post('/api/vms/101/snapshots/before/rollback'),
      owner.del('/api/vms/101/snapshots/before'),
    ]);
    assert.deepEqual(results.map((r) => r.status), Array(results.length).fill(409), results.map((r) => r.text).join('\n'));
    assert.equal(db.prepare('SELECT user_id FROM vms WHERE vmid = 101').get().user_id, owner.userId);
    assert.equal(db.prepare('SELECT deleting FROM users WHERE id = ?').get(owner.userId).deleting, 0);
    const done = await waitFor(() => db.prepare("SELECT * FROM backup_jobs WHERE id = ? AND state IN ('done','failed')").get(restored.json.id));
    assert.equal(done.state, 'done', done.error);
  } finally { db.close(); await stack.stop(); }
});
