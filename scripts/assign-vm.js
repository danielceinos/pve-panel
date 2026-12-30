// Usage: npm run vm:assign -- <vmid> <email> ["Display name"]
import { db } from '../src/db.js';
import { assignGuest } from '../src/assignments.js';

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

try {
  const { guest } = await assignGuest(vmid, user.id, label ?? null);
  console.log(`Assigned ${guest.type} ${vmid} (${guest.name}, node ${guest.node}) to ${email}`);
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
