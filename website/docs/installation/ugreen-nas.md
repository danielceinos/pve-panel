---
title: UGREEN NAS (UGOS Pro)
sidebar_position: 4
---

UGOS Pro's Docker app runs Compose projects from a folder on the NAS; no terminal
is needed for the normal setup. (DXP models; the DH2300 has no Docker support.)

The steps below build the panel on the NAS. First get the project on your PC, with
`git clone https://github.com/danielceinos/pve-panel.git` or with **Code → Download ZIP**
on [GitHub](https://github.com/danielceinos/pve-panel).

**Without building on the NAS:** if GitHub builds [your own image](prebuilt-image.md), upload
only `deploy/docker-compose.yml` (as `docker-compose.yml`) and your `.env` with `PANEL_IMAGE`
into `/volume1/docker/pve-panel` and do steps 3 to 5 below.

1. **Prepare `.env` on your PC:** copy `example.env` to `.env` and fill in the
   Proxmox settings and a long random `JWT_SECRET` (generate it with
   `openssl rand -base64 48`; the panel refuses short or placeholder values).
   For the first start add
   `INITIAL_ADMIN_EMAIL` and `INITIAL_ADMIN_PASSWORD` (at least 12 characters):
   the panel creates that administrator on first start if no accounts exist.
   The Compose file binds the customer port to loopback by default. For direct
   LAN access over `http://<nas-ip>:3000`, set `PANEL_BIND` to the NAS's LAN IP
   (or `0.0.0.0` behind your router firewall) and `COOKIE_SECURE=false` only
   while testing plain http. Prefer the Caddy profile or a private reverse proxy
   with its address in `TRUSTED_PROXIES` and `COOKIE_SECURE=true`.
2. **Upload:** in the UGOS **Files** app, open the `docker` shared folder, create a
   folder `pve-panel` and upload the project into it: `Dockerfile`,
   `docker-compose.yml`, `docker-compose.caddy.yml`, `Caddyfile`, `package.json`, `package-lock.json`, `.env`
   and the folders `src`, `web`, `scripts`, `docs`. Don't upload `node_modules`.
   Check that `.env` really arrived as `.env` (not `.env.txt`).
3. **Deploy:** open the **Docker** app, go to **Project**, click **Create**, name it
   `pve-panel` and choose `/volume1/docker/pve-panel` as the path. The existing
   `docker-compose.yml` is used; start the deployment. The first build downloads
   the Node image and dependencies and takes a few minutes. The container should
   then show as running and, after about 20 seconds, healthy.
4. **Sign in** at `http://<nas-ip>:3000` (customer panel, with `PANEL_BIND` set
   for LAN access as above) with the initial admin, then remove
   `INITIAL_ADMIN_PASSWORD` from `.env` on the NAS.
5. **Let the NAS reach Proxmox:** add the NAS's IP to the `management` IPSet on
   Proxmox (see [host firewall](../networking/customer-networks.md)), otherwise the panel can't call the
   Proxmox API on port 8006.

**Admin interface on the NAS:** by default it's published only on the NAS itself
(`127.0.0.1:3001`). Either enable SSH on the NAS (Control Panel, Terminal) and
open a tunnel from your PC, `ssh -L 3001:127.0.0.1:3001 <user>@<nas-ip>`, then
browse to `http://localhost:3001`; or, in `docker-compose.yml`, replace that line
with the commented alternative using the NAS's LAN IP (never forward it on your
router).

**If the Project wizard doesn't build the image** (older UGOS versions only run
ready-made images), build it once over SSH and then manage it in the Docker app:

```bash
cd /volume1/docker/pve-panel
sudo docker compose up -d --build
```

**Updating:** upload the new files over the old ones (keep `.env`), then rebuild
the project in the Docker app (or `sudo docker compose up -d --build`). Data stays
in the `panel-data` volume. For backups:
`sudo docker compose exec panel npm run db:backup`, then
`sudo docker compose cp panel:/app/data/backups /volume1/docker/pve-panel/backups`.

**Ports:** 3000 and 3001 are normally free on UGOS. The optional Caddy/HTTPS
setup uses both Compose files as shown in [Docker Compose](docker.md), needs
ports 80 and 443 and does not publish port 3000 on the host; if
UGOS or another app already uses 80/443, keep the panel on loopback 3000 behind
your existing private reverse proxy and set `TRUSTED_PROXIES` to that proxy's
address.
