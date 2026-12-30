// Usage: npm run vm:assign -- <vmid> <email> ["Display name"]
import { db } from '../src/db.js';
import { guestForBinding, guestIdentityMatches } from '../src/pve.js';

const [vmidArg, email, label] = process.argv.slice(2);
const vmid = Number(vmidArg);

if (!Number.isInteger(vmid) || !email) {
  console.error('Usage: npm run vm:assign -- <vmid> <email> ["Display name"]');
  process.exit(1);
}

const user = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
if (!user) {
  console.error(`No user with email ${email}. Create one with npm run user:create.`);
  process.exit(1);
}

const guest = await guestForBinding(vmid);
const previous = db.prepare('SELECT * FROM vms WHERE vmid = ?').get(vmid);
const sameGuest = guestIdentityMatches(previous, guest);
if (!sameGuest) db.prepare('DELETE FROM backups WHERE vmid = ?').run(vmid);
db.prepare(`
  INSERT INTO vms (vmid, user_id, type, label, guest_uid, guest_rtime) VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(vmid) DO UPDATE SET user_id = excluded.user_id, type = excluded.type, label = excluded.label,
    guest_uid = excluded.guest_uid, guest_rtime = excluded.guest_rtime
`).run(vmid, user.id, guest.type, label ?? null, guest.uid, guest.rtime);
if (previous && (!sameGuest || previous.user_id !== user.id)) {
  db.prepare('DELETE FROM tasks WHERE vmid = ?').run(vmid);
  db.prepare('DELETE FROM tailscale WHERE vmid = ?').run(vmid);
  db.prepare('DELETE FROM winupdates WHERE vmid = ?').run(vmid);
  db.prepare('DELETE FROM backup_schedules WHERE vmid = ?').run(vmid);
  if (!sameGuest) db.prepare(`UPDATE vms SET state = 'ready', error = NULL, progress = NULL,
    created_by_customer = 0, spec = NULL, ostype = NULL WHERE vmid = ?`).run(vmid);
  db.prepare(`UPDATE vms SET expires_at = NULL, expiry_set_at = NULL, expiry_manual = 0,
    expired_at = NULL, expiry_notified = NULL, self_extended = 0,
    assigned_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE vmid = ?`).run(vmid);
}

console.log(`Assigned ${guest.type} ${vmid} (${guest.name}, node ${guest.node}) to ${email}`);
