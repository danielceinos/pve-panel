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

The customer panel listens on `127.0.0.1:3000` by default, and the admin portal
on `127.0.0.1:3001`. Put a reverse proxy on the same host in front of the
customer panel and set `TRUSTED_PROXIES=127.0.0.1` so it receives the real client
address and HTTPS scheme (see [HTTPS and reverse proxy](reverse-proxy.md)). For
direct LAN access, set `HOST` to the private/LAN address (or `0.0.0.0` behind a
firewall) and keep the port closed on your router.

For local testing over plain http, set `COOKIE_SECURE=false`, otherwise the browser
won't store the session cookie.
