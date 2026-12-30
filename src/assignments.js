import { db } from './db.js';
import { beginGuestOperation } from './backups.js';
import { applyCustomerRule } from './expiry.js';
import { checkNoForeignNetwork } from './network.js';
import { guestForBinding, guestIdentityMatches, guestPath, invalidateGuestCache } from './pve.js';

export async function assignGuest(vmid, userId, label) {
  const release = beginGuestOperation(vmid);
  try {
    const guest = await guestForBinding(vmid);
    const previous = db.prepare('SELECT * FROM vms WHERE vmid = ?').get(vmid);
    if (previous?.user_id !== userId || !guestIdentityMatches(previous, guest)) {
      await checkNoForeignNetwork(guestPath(guest), userId);
    }
    return bindGuest(guest, userId, label);
  } finally { release(); }
}

function bindGuest(guest, userId, label) {
  const vmid = guest.vmid;
  db.exec('BEGIN IMMEDIATE');
  try {
    const user = db.prepare('SELECT id, email FROM users WHERE id = ? AND deleting = 0').get(userId);
    if (!user) throw Object.assign(new Error('That customer no longer exists'), { statusCode: 400 });
    const previous = db.prepare('SELECT * FROM vms WHERE vmid = ?').get(vmid);
    const sameGuest = guestIdentityMatches(previous, guest);
    const renamedOnly = sameGuest && previous.user_id === userId;
    if (previous && !['ready', 'failed'].includes(previous.state)) {
      throw Object.assign(new Error('Wait until the current server operation has finished'), { statusCode: 409 });
    }
    db.prepare(`
      INSERT INTO vms (vmid, user_id, type, label, guest_uid, guest_rtime) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(vmid) DO UPDATE SET user_id = excluded.user_id, type = excluded.type, label = excluded.label,
        guest_uid = excluded.guest_uid, guest_rtime = excluded.guest_rtime
    `).run(vmid, userId, guest.type, label, guest.uid, guest.rtime);
    if (!renamedOnly) {
      // Provider-only backup records are retained; their assignment token no
      // longer matches and therefore cannot authorize the new guest or owner.
      db.prepare('DELETE FROM tasks WHERE vmid = ?').run(vmid);
      db.prepare('DELETE FROM tailscale WHERE vmid = ?').run(vmid);
      db.prepare('DELETE FROM winupdates WHERE vmid = ?').run(vmid);
      db.prepare('DELETE FROM backup_schedules WHERE vmid = ?').run(vmid);
      if (previous) {
        db.prepare(`UPDATE vms SET state = 'ready', error = NULL, progress = NULL,
          created_by_customer = 0, spec = NULL, ostype = NULL WHERE vmid = ?`).run(vmid);
      }
      db.prepare(`UPDATE vms SET expires_at = NULL, expiry_set_at = NULL, expiry_manual = 0,
        expired_at = NULL, expiry_notified = NULL, self_extended = 0,
        assigned_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE vmid = ?`).run(vmid);
      applyCustomerRule(userId);
    }
    db.exec('COMMIT');
    invalidateGuestCache();
    return { guest, user, renamedOnly };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
