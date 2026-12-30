---
title: Docker Compose
sidebar_position: 2
---

The project includes a `Dockerfile`, a `docker-compose.yml` and a `Caddyfile`.
The image is small and pure JavaScript, so it builds the same on amd64 and arm64.
It runs as an unprivileged user, has a health check, and stops cleanly within
milliseconds on `docker stop`.

```bash
git clone https://github.com/danielceinos/pve-panel.git
cd pve-panel
cp example.env .env            # fill in PVE_* and JWT_SECRET, etc.
# Generate JWT_SECRET with: openssl rand -base64 48
docker compose up -d --build

# first administrator (and all other helper commands) inside the container
docker compose exec panel npm run user:create -- admin@example.com 'a-long-password' --admin
```

- **Ports:** the customer panel on `127.0.0.1:3000` and the admin interface on
  `127.0.0.1:3001` of the Docker host only by default (SSH tunnel as before). The
  container itself listens on all interfaces; the compose file keeps both ports
  local. For direct LAN access without a reverse proxy, set `PANEL_BIND` to the
  NAS/host LAN address (or `0.0.0.0` behind a firewall). `HOST`, `ADMIN_HOST` and
  `DB_PATH` are set by the compose file, whatever `.env` says.
- **Data:** the database lives in the `panel-data` volume. Back it up while the
  panel runs with `docker compose exec panel npm run db:backup` (writes a
  consistent copy to `/app/data/backups/`), then copy it out:
  `docker compose cp panel:/app/data/backups ./backups`.
- **HTTPS with automatic certificates:** set `PANEL_DOMAIN=panel.example.com` in
  `.env` (DNS pointing at this host, ports 80 and 443 reachable) and start with
  `docker compose -f docker-compose.yml -f docker-compose.caddy.yml --profile https up -d --build`.
  Caddy gets and renews a Let's Encrypt certificate and forwards to the panel,
  including the console's WebSockets. Set `COOKIE_SECURE=true` and
  `PANEL_PUBLIC_URL=https://panel.example.com`. The override removes the
  host-published customer HTTP port, so only Caddy publishes 80/443. Caddy uses
  a fixed address on a dedicated Compose network, and `TRUSTED_PROXIES` trusts only
  that address so real client addresses and the HTTPS scheme reach the panel. If
  `172.30.0.0/24` clashes with an existing network, override
  `PANEL_PROXY_SUBNET`, `PANEL_PROXY_CADDY_IP` and `PANEL_PROXY_PANEL_IP` as in
  `example.env`. The trust setting follows Caddy's address automatically. Do not
  attach untrusted containers to this network. The override requires Docker
  Compose 2.24.4 or newer for `!override`.
- **Proxmox TLS:** `PVE_URL` must use `https://` and certificates are always
  verified in production. Use a trusted certificate, or mount `pve-root-ca.pem`
  (see the commented line in `docker-compose.yml`) and set
  `PVE_CA_FILE=/app/certs/pve-root-ca.pem`. The API and the console use the same
  certificate settings. The panel refuses plain HTTP and disabled verification.
- **Changing settings:** after every change in `.env`, run `docker compose up -d` again.
  `docker compose restart` keeps the old settings.
- **Updating:** `git pull`, then `docker compose up -d --build`; the database is
  migrated at start, the volume keeps everything. If you edited `docker-compose.yml`,
  `git pull --autostash` keeps your changes.
- **Networking:** the container needs outbound access to the Proxmox API (8006)
  and, for single sign-on, to your identity provider. The panel host's clock
  (which containers share) must be right for 2FA codes.
