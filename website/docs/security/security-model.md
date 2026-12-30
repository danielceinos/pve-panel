---
title: Security model
sidebar_position: 1
---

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
- **Console:** console sessions are single-use, expire after 30 seconds, and are
  bound to the user who created them.
- **Sessions:** httpOnly, `SameSite=Strict` JWT cookie; the user is re-read from the
  database on every request so deleted accounts lose access immediately.
- **MCP tokens:** personal bearer tokens for `/mcp` are random 256-bit values. Only their
  SHA-256 hash is stored, the secret is shown once, and revocation takes effect on the
  next request. Creating one needs a recent sign-in or the password. Each tool call acts
  as the token owner through the normal customer API, so ownership checks, plan limits
  and audit logging apply; the admin API is not exposed. Tokens are deleted with the
  account.
- **Rate limits** on sign-in, power actions, snapshots, console and MCP.
- **Audit log** of every sign-in and action, readable at `/api/admin/audit`.
