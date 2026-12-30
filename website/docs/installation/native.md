---
title: Install without Docker
sidebar_position: 5
---

Requires Node.js 22.13 or newer (it uses Node's built-in `node:sqlite`, so there is nothing to compile).

:::warning Keep Node.js patched
Use the newest patch release of Node.js 22 or 24 (at least **22.23.4** or **24.22.1**,
which fix CVE-2026-111497 in the bundled Brotli decoder and further security issues).
The Docker image already contains a fixed version.
:::

```bash
npm install
cp example.env .env     # then fill in PVE_URL, PVE_TOKEN_ID, PVE_TOKEN_SECRET, JWT_SECRET
```

Create the first administrator on the command line:

```bash
npm run user:create -- admin@example.com 'a-long-password' --admin
```

Then open the admin interface on port 3001 to add customers, assign servers,
offer templates, set limits, reset passwords and read the activity log.



```bash
npm start          # production
npm run dev        # restarts on file changes
```

The connection to Proxmox must use `https://` with a verified certificate. Use a
trusted Proxmox certificate, or securely copy `/etc/pve/pve-root-ca.pem` from
your Proxmox cluster to the panel host and set `PVE_CA_FILE` to the copied file.
Plain `http://` and `PVE_VERIFY_TLS=false` fail at startup unless you explicitly
opt in for local development with `NODE_ENV=development` and
`PVE_ALLOW_INSECURE=true`; never do that on a real deployment.

For local testing of the panel over plain http, set `COOKIE_SECURE=false`,
otherwise the browser won't store the session cookie.
