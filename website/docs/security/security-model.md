---
title: Security model
sidebar_position: 1
---

Before production, follow the [production hardening checklist](./production-hardening.md)
and validate it on your own Proxmox environment. These controls are not a
substitute for independent network isolation and recovery checks.

- **Ownership:** assignments bind the customer and VMID to Proxmox's guest `uid`
  and registration time `rtime`. `verifyGuestIdentity(row)` fetches fresh cluster
  resources and checks the current database assignment before a guest action. A
  missing or changed identity fails closed. Lists do not expose another guest's
  details. Proxmox VE 9.2.33 or newer is required on every node; older versions and
  old panel assignments without a verified identity are not trusted. An admin must
  verify and explicitly reassign those servers after upgrading.
- **Creation:** the panel puts a one-use marker in the new guest's description,
  captures its native identity while the creation task is running and the guest
  is locked, then checks both identity and marker after the task succeeds. This
  needs read-only `VM.Audit` on `/vms`, because a clone joins its pool only after
  creation. The native identity, not the marker, is used afterwards.
  If this cannot be verified in time, setup fails closed. Reinstall binds the new
  guest identity. Restoring over an existing guest keeps its Proxmox identity;
  restoring to a free VMID gets a new registration time and needs reassignment.
- **Node lookup:** the node and guest identity come from fresh `/cluster/resources`
  for actions, so live migration does not depend on a stored node.
- **Limits:** Proxmox does not offer an atomic “perform this action only if this
  identity still matches” API. A privileged operator changing a guest between the
  check and the action can still race the panel. Keep Proxmox access restricted and
  coordinate external guest changes with the panel. The panel trusts Proxmox to
  protect its own read-only identity metadata.
- **Tasks:** users can only poll task IDs recorded in the `tasks` table for them.
- **Console:** a ticket is single-use, expires after 30 seconds and is bound to the
  session and server assignment that opened it. The relay checks these while the
  console is open and disconnects when access ends.
- **Sessions:** the browser has an httpOnly, `SameSite=Strict` cookie. The panel also
  checks the session in its database. Logout ends that session on the server.
  Changes to passwords, sign-in methods or administrator rights revoke affected
  sessions and MCP tokens. Upgrading from older versions requires a fresh sign-in.
  The panel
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
- **File uploads** are bound to the server assignment that started them. Every request, and
  every command inside the server, checks it again; an upload ends when the server is
  reassigned or replaced. Uploads write with administrator rights, so whoever may upload
  controls the server: like the console, they need its network isolation to be verified.
  `UPLOAD_MAX_MB=0` switches them off ([File uploads](../features/file-uploads.md)).
- **Rate limits** on sign-in, power actions, snapshots, console and MCP.
- **Audit log** of every sign-in and action, readable at `/api/admin/audit`.
