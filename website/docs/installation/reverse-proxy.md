---
title: HTTPS and reverse proxy
sidebar_position: 7
---

Terminate TLS in front of the customer panel, and publish only that port. The
panel listens on `127.0.0.1:3000` by default. Keep that loopback binding (or
another private interface) and list only your reverse proxy's address in
`TRUSTED_PROXIES`:

```env
TRUSTED_PROXIES=127.0.0.1
COOKIE_SECURE=true
```

`TRUSTED_PROXIES` accepts comma-separated IP addresses or CIDRs. Empty means no
forwarding headers are trusted, so direct clients keep their real address and
scheme. The admin port has its own `ADMIN_TRUSTED_PROXIES` list. Never trust
broad ranges such as `0.0.0.0/0`. Trusting loopback also trusts every local
process that can connect. For Docker, the connecting address seen inside the
container can be a Docker gateway rather than 127.0.0.1. Do not trust a shared
gateway if direct clients can arrive through it; use a dedicated proxy network.

The console needs websocket upgrades. The proxy must replace `Host`,
`X-Forwarded-For` and `X-Forwarded-Proto`, not pass caller-supplied values:

```nginx
server {
    listen 443 ssl http2;
    server_name panel.example.com;
    # ssl_certificate ...;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host panel.example.com;
        proxy_set_header X-Forwarded-Host panel.example.com;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 1h;
    }
}
```

For direct LAN access without a reverse proxy (not recommended for production),
set `HOST` to the private/LAN address (or `0.0.0.0` behind a firewall), set
`COOKIE_SECURE=false` only if you accept plain HTTP, and keep the port closed on
your router.
