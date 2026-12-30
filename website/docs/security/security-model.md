---
title: Security model
sidebar_position: 1
---

Before production, follow the [production hardening checklist](./production-hardening.md)
and validate it on your own Proxmox environment. These controls are not a
substitute for independent network isolation and recovery checks.

- **Ownership:** `ownedGuest()` in `routes/vms.js` is the single gate for every
  per-server route. Add new per-server routes through it.
- **Node lookup:** the node is resolved from `/cluster/resources` on each request,
  so live migration doesn't break anything.
- **Tasks:** users can only poll task IDs recorded in the `tasks` table for them.
- **Console:** console sessions are single-use, expire after 30 seconds, and are
  bound to the user who created them.
- **Sessions:** httpOnly, `SameSite=Strict` JWT cookie; the user is re-read from the
  database on every request so deleted accounts lose access immediately. The panel
  refuses to start with an empty, short or placeholder `JWT_SECRET`; it never
  generates or replaces the secret itself. The same secret derives the admin session
  key and the encryption keys for stored 2FA and SMTP secrets, so changing it signs
  everyone out and makes those stored secrets unreadable.
- **MCP tokens:** personal bearer tokens for `/mcp` are random 256-bit values. Only their
  SHA-256 hash is stored and the secret is shown once. MCP is disabled by default;
  enabling it requires `MCP_ENABLED=true`. Tokens expire within 1–90 days (30 by
  default), and are read-only unless write access is explicitly selected. Creating one
  requires a customer session and password confirmation. Revocation stops new requests
  and remaining batch messages, but not work already started. Each tool call acts as
  the token owner through the normal customer API; the admin API is not exposed.
  Password resets and account security resets revoke tokens. Legacy non-expiring
  tokens are revoked during migration.
- **Rate limits** on sign-in, power actions, snapshots, console and MCP.
- **Audit log** of every sign-in and action, readable at `/api/admin/audit`.
