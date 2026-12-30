---
title: Install without Docker
sidebar_position: 5
---

Requires Node.js 22.13 or newer (it uses Node's built-in `node:sqlite`, so there is nothing to compile).

:::warning Keep Node.js patched
Use the newest patch release of Node.js 22 or 24 (at least **22.24.0** or **24.24.0**,
from the December 2026 security release).
The Docker image already contains a fixed version.
:::

```bash
git clone https://github.com/danielceinos/pve-panel.git
cd pve-panel
npm ci
cp example.env .env     # then fill in PVE_URL, PVE_TOKEN_ID, PVE_TOKEN_SECRET and JWT_SECRET
```

Generate `JWT_SECRET` with `openssl rand -base64 48` (at least 32 characters;
the panel refuses to start with an empty, short or placeholder value).
Changing `JWT_SECRET` later signs everyone out and makes stored two-factor and
SMTP secrets unreadable, so set those up again afterwards.

Servers you assign yourself stay blocked until you set `TRUST_ASSIGNED_NETWORKS=true`:
customers can see them, but not start them, open their console or upload files. See
[Customer networks](../networking/customer-networks.md) before you switch it on.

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

Restart the panel after every change in `.env`. To update it, run `git pull` and `npm ci`,
then restart it.

The connection to Proxmox must use `https://` with a verified certificate. Use a
trusted Proxmox certificate, or securely copy `/etc/pve/pve-root-ca.pem` from
your Proxmox cluster to the panel host and set `PVE_CA_FILE` to the copied file.
Plain `http://` and `PVE_VERIFY_TLS=false` fail at startup unless you explicitly
opt in for local development with `NODE_ENV=development` and
`PVE_ALLOW_INSECURE=true`; never do that on a real deployment.

The customer panel listens on `127.0.0.1:3000` by default, and the admin portal
on `127.0.0.1:3001`. Put a reverse proxy on the same host in front of the
customer panel and set `TRUSTED_PROXIES=127.0.0.1` so it receives the real client
address and HTTPS scheme (see [HTTPS and reverse proxy](reverse-proxy.md)). For
direct LAN access, set `HOST` to the private/LAN address (or `0.0.0.0` behind a
firewall) and keep the port closed on your router.

For local testing of the panel over plain HTTP, set `COOKIE_SECURE=false` so
the browser can store the session cookie.
