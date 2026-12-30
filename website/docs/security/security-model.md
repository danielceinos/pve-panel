---
title: Security model
sidebar_position: 1
---

- **Ownership:** `ownedGuest()` in `routes/vms.js` is the single gate for every
  per-server route. Add new per-server routes through it.
- **Node lookup:** the node is resolved from `/cluster/resources` on each request,
  so live migration doesn't break anything.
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
- **File uploads** pass the same ownership check on every request. They write into the
  customer's own server with administrator rights, so whoever may upload controls that
  server; `UPLOAD_MAX_MB=0` switches them off ([File uploads](../features/file-uploads.md)).
- **Rate limits** on sign-in, power actions, snapshots, console and MCP.
- **Audit log** of every sign-in and action, readable at `/api/admin/audit`.
