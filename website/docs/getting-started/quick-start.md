---
title: Quick start
sidebar_position: 1
---

The fastest way to run PVE Panel is Docker Compose: copy this repository to your server and
let Docker build the panel there. You need Git, and Docker with its Compose plugin. Without
Docker, see [Install without Docker](../installation/native.md).

> **Install it from this repository.** The container image and the documentation website of
> the original project belong to another version. It has no
> [file uploads](../features/file-uploads.md) and lacks the security fixes made here.

## 1. Prepare Proxmox

Create the service account, role, pool and API token as described in
[Prepare Proxmox VE](../installation/proxmox.md). You need the token ID and secret.
File uploads are on by default and need
[one more right](../installation/proxmox.md#guest-agent-commands-windows-tailscale-windows-updates-uploads).

## 2. Copy the repository

```bash
git clone https://github.com/danielceinos/pve-panel.git
cd pve-panel
cp example.env .env
```

Generate the signing secret with `openssl rand -base64 48`, then edit `.env`
and set at least:

```ini
# must be https://; the Proxmox certificate is always verified
PVE_URL=https://pve.example.com:8006
PVE_TOKEN_ID=panel@pve!panel
PVE_TOKEN_SECRET=your-token-secret
# Paste the output of: openssl rand -base64 48
JWT_SECRET=

# servers you assign yourself stay blocked until you set this to true; see below
TRUST_ASSIGNED_NETWORKS=false

# first administrator, created on the first start
INITIAL_ADMIN_EMAIL=admin@example.com
INITIAL_ADMIN_PASSWORD=a-long-password

# only while testing over plain http, with PANEL_BIND set for LAN access
COOKIE_SECURE=false

# customer panel published on loopback only by default; set the host's LAN IP
# (or 0.0.0.0 behind a firewall) only for direct LAN access
PANEL_BIND=127.0.0.1
```

**Servers you assign yourself:** customers can see them, but not start them, open their
console or upload files, until you set `TRUST_ASSIGNED_NETWORKS=true`. With it you confirm
that these servers can reach neither other customers nor your internal networks. The panel
can't check that. See [Customer networks](../networking/customer-networks.md).

**Certificate:** Proxmox signs its own certificate unless you installed another one. The panel
then needs a copy of `/etc/pve/pve-root-ca.pem`: see *Proxmox TLS* under
[Docker Compose](../installation/docker.md).

## 3. Start

```bash
docker compose up -d --build
```

The first build takes a few minutes. About 20 seconds later, `docker compose ps` shows the
container as **healthy**.

## 4. Sign in

| Interface | Address |
|---|---|
| Customer portal | `http://127.0.0.1:3000` on the Docker host (set `PANEL_BIND` for LAN) |
| Admin interface | `http://127.0.0.1:3001` on the Docker host — from your PC via `ssh -L 3001:127.0.0.1:3001 you@host` |

Sign in to the admin interface with the initial administrator, then remove
`INITIAL_ADMIN_PASSWORD` from `.env`.

## 5. Assign a server and upload a file

1. In the admin interface, add a customer under **Customers** and assign a virtual machine to
   them under **Servers**.
2. Run the **Setup check**. It finds missing rights and blocked servers, and shows what to do.
3. Sign in to the customer portal as this customer, open the server and drop a file on its
   page. If the server can't take files, the **Files** tab says why.

After every change in `.env`, run `docker compose up -d` again: `docker compose restart` keeps
the old settings.

## Next steps

- Add customers and assign servers: [Servers and customers](../administration/servers-and-customers.md)
- Offer templates for self-service: [Linux and Windows templates](../guides/templates.md)
- Isolated networks per customer: [Customer networks](../networking/customer-networks.md)
- Production: [HTTPS and reverse proxy](../installation/reverse-proxy.md), `COOKIE_SECURE=true`
- Using Portainer or a NAS: [Prebuilt image and Portainer](../installation/prebuilt-image.md), [UGREEN NAS](../installation/ugreen-nas.md)
