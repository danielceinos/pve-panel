<div align="center">

# PVE Panel

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="website/static/img/logo-dark.png">
  <img width="560" alt="PVE Panel logo" src="website/static/img/logo.png">
</picture>



### A modern self-service portal for Proxmox VE

Give users a clean, secure interface to manage **only their own virtual machines and containers** — without exposing the Proxmox VE interface or API credentials.

[![Proxmox VE](https://img.shields.io/badge/Proxmox%20VE-9.2.33%2B-E57000?logo=proxmox&logoColor=white)](https://www.proxmox.com/)
[![Node.js](https://img.shields.io/badge/Node.js-22.13%2B-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Docker](https://img.shields.io/badge/Docker-ready-2496ED?logo=docker&logoColor=white)](https://www.docker.com/)
[![OIDC](https://img.shields.io/badge/Auth-OIDC%20%2B%202FA-6C63FF)](#-authentication)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Docs](https://img.shields.io/badge/Docs-in%20this%20repository-3558E6)](website/docs/intro.md)
[![AI-assisted](https://img.shields.io/badge/Built%20with-AI%20assistance-8A2BE2)](#-ai-assisted-development)

[Features](#-features) ·
[Screenshots](#️-screenshots) ·
[Architecture](#️-architecture) ·
[Quick Start](#-quick-start) ·
[Networking](#-customer-network-isolation) ·
[Authentication](#-authentication) ·
[Deployment](#-deployment) ·
[Versions](#-versions--updates) ·
[Security](#️-security-model) ·
[AI use](#-ai-assisted-development) ·
[License](#-license) ·
[Documentation](website/docs/intro.md)

</div>

---

> **This is a fork** of [sebastianflint/pve-panel](https://github.com/sebastianflint/pve-panel) with drag and drop file uploads and
> additional security fixes. [Install it from this repository](#-quick-start): the container image, the
> releases and the documentation website of the original project belong to another version, without them.

## Overview

**PVE Panel** turns a Proxmox VE environment into a lightweight self-service platform.

Users receive a dedicated portal where they can manage assigned servers, open consoles, view usage data, work with snapshots, and — when enabled — provision new systems from administrator-approved templates.

Administrators retain control over templates, quotas, ownership, networking, authentication, and lifecycle operations.

The browser **never communicates directly with Proxmox VE** and never receives the Proxmox API token.

```text
┌──────────────────────┐
│      Customers       │
└──────────┬───────────┘
           │ HTTPS :443 (reverse proxy)
           ▼
┌──────────────────────────────────────────────┐
│                  PVE Panel                   │
│                                              │
│  Customer Portal        Admin Interface      │
│  :3000                  :3001                │
│                         localhost by default │
│                                              │
│  Fastify · SQLite · Jobs · Auth · Audit      │
└──────────────────────┬───────────────────────┘
                       │ Proxmox API Token
                       ▼
              ┌──────────────────┐
              │   Proxmox VE     │
              │ VM · LXC · SDN   │
              └──────────────────┘
```

The customer and administration portals run as **separate web servers** in the same process. They use separate session cookies and signing keys, and the customer-facing server does not expose administrator routes.

> 📘 This README is the overview. Every setup step, permission, firewall rule and troubleshooting tip is in the **[documentation](website/docs/intro.md)**.

---

## 🤖 AI-assisted development

PVE Panel was built with substantial help from an AI assistant (**Claude by Anthropic**). To be transparent about what that means:

**Created with AI assistance**

- most of the source code (backend, customer and admin portals, scripts)
- the Docker, Compose and GitHub Actions setup
- the documentation, the README and the [documentation website](website)
- automated tests during development, largely against simulated Proxmox, guest-agent, SMTP and WireGuard environments and a certified test OpenID provider
- the screenshots, taken from such a test environment with sample data

**Done by the maintainer**

- defining the requirements and deciding on features and design
- running and testing the panel against a real Proxmox VE environment and reporting problems, which were then fixed
- publishing, versioning and operating the project

**What this means for you**

- An automated test suite (unit, API and browser tests) runs on every change, and releases are only published when it passes. It runs against a **simulated** Proxmox, so it can't replace validating your own environment.
- Not every feature has been tested in every real-world combination — especially provider-specific setups (OIDC providers, mail servers, NAS models, Windows editions).
- AI-generated code can contain mistakes, including security-relevant ones. Review the code and the [security model](#️-security-model) before using PVE Panel in production, and validate customer isolation yourself (see [Recommended validation](#-recommended-validation)).
- Issues and pull requests are reviewed and handled by the maintainer.

---

## ✨ Features

### Customer self-service

- Start, shut down, restart and force-stop assigned systems
- Manage both **QEMU VMs and LXC containers**
- Live **network map** of the customer's private network, servers and VPN
- View live status and guest information, with Windows / Linux recognition
- Display CPU, memory, disk and network usage graphs
- Create, restore and delete snapshots (optionally including RAM)
- Launch an integrated browser console
- Drop files on a server's page to copy them into the server
- Create new servers from administrator-approved templates
- Reinstall self-created servers from a template (same name, size and network address)
- Resize self-created servers within their plan (CPU, memory, disk)
- Install Windows updates with one click (optional snapshot first, automatic restarts)
- Delete self-created servers
- View provisioning progress and actionable failure messages
- Manage personal VPN devices
- Connect servers to a personal Tailscale network
- Back up, restore and download single files from backups (Proxmox Backup Server)
- Create LXC containers from the images offered by the administrator
- Manage their own two-factor authentication and passkeys
- Connect AI assistants through MCP with personal access tokens (opt-in)
- See which panel version they're using

### Administrator experience

- Create and manage customer accounts
- Assign existing Proxmox VMs or containers to users
- Configure provisioning quotas and limits
- Publish selected templates
- Start, stop, restart and delete customer-owned servers
- Review provisioning jobs and failures
- Reset passwords and 2FA, require 2FA per user, link/unlink single sign-on
- Review the activity/audit log
- Monitor WireGuard and Tailscale usage
- Delete customers together with their owned infrastructure
- See the running version and whether an update is available
- Configure email (SMTP) in the admin portal and invite users by email
- Give single customers or servers an expiry date: reminders, automatic stop, grace period, deletion
- Run a setup check that finds missing Proxmox rights, broken templates and isolation gaps, with the fix for each

### Provisioning

PVE Panel supports automated provisioning for both Linux and Windows workloads.

**Linux**

- Cloud-init
- Hostname
- User credentials
- SSH keys
- CPU and memory sizing
- Disk expansion
- DHCP networking
- QEMU Guest Agent integration

**Windows**

- Sysprep-based templates
- Automated OOBE handling
- Administrator password replacement (verified inside Windows)
- Computer rename
- QEMU Guest Agent configuration
- DHCP cleanup and validation
- Windows setup-state detection
- Automatic reboot and readiness checks

---

## 🖼️ Screenshots

| Customer dashboard | Server details |
|---|---|
| ![Customer dashboard](docs/screenshots/customer-dashboard.png) | ![Server details](docs/screenshots/server-details.png) |

| Admin portal | Provisioning |
|---|---|
| ![Admin portal](docs/screenshots/admin-dashboard.png) | ![Provisioning](docs/screenshots/provisioning.png) |

| Sign-in | Version & updates |
|---|---|
| ![Sign-in](docs/screenshots/sign-in.png) | ![About](docs/screenshots/admin-about.png) |

---

## 🏗️ Architecture

PVE Panel deliberately separates the customer-facing application from Proxmox VE.

```text
Customer Browser
      │
      │ HTTPS
      ▼
┌───────────────┐
│ Customer UI   │
│ Port 3000     │
└───────┬───────┘
        │
        ▼
┌───────────────────────────────┐
│           PVE Panel           │
│                               │
│ Authentication                │
│ Ownership checks              │
│ Provisioning jobs             │
│ Snapshot / power operations   │
│ Console proxy                 │
│ Audit logging                 │
│ SDN / VPN management          │
└───────────────┬───────────────┘
                │
                │ API token
                ▼
        ┌───────────────┐
        │ Proxmox VE    │
        └───────────────┘
```

Every server-specific request is checked against the internal ownership database before PVE Panel contacts Proxmox.

A resource that does not belong to the signed-in customer is returned as **404**, just like a resource that does not exist.

---

## 🚀 Quick Start

### Requirements

- Proxmox VE with `pve-manager` **9.2.33 or newer on every node**
- Node.js **22.13+** for a native installation (use the newest patch release of 22 or 24: at least 22.24.0 / 24.24.0 for the December 2026 security fixes)
- or Docker / Docker Compose (also Portainer or a NAS Docker app)
- A dedicated Proxmox API user/token
- Optional: Proxmox SDN for isolated customer networks
- Optional: QEMU Guest Agent for richer VM integration

---

## 1. Prepare Proxmox VE

Create a dedicated service account and a restricted role:

```bash
pveum user add panel@pve --comment "PVE Panel"

# Proxmox VE 9
pveum role add PanelCustomer --privs \
"VM.Audit VM.PowerMgmt VM.Console VM.Snapshot VM.Snapshot.Rollback VM.GuestAgent.Audit"

pveum pool add customers
pveum acl modify /pool/customers --users panel@pve --roles PanelCustomer

# Token inherits the user's permissions.
pveum user token add panel@pve panel --privsep 0
```

Store the generated token secret securely.

> With `--privsep 0` the token inherits the user's rights. If you use
> `--privsep 1`, Proxmox computes the token's effective permissions as the
> intersection of the user's and the token's ACLs: grant each role to the user
> (or group) and also to the token with `--tokens 'panel@pve!panel'`. Check
> both with `pveum user permissions` and `pveum user token permissions`.

**File uploads** are on by default and need one more right, because the panel writes the
files through the guest agent:

```bash
pveum role modify PanelCustomer --append 1 --privs "VM.GuestAgent.Unrestricted"
```

Without uploads, leave it out and set `UPLOAD_MAX_MB=0` in `.env`.

Do not use `root@pam` or a broad administrator role. Add only the rights for
the features you enable. Use the **Setup check** as a starting point and review
effective permissions and inherited ACLs independently.

Add customer-managed systems to the dedicated pool:

```bash
pveum pool modify customers --vms 101,102
```

Review direct and inherited access rules. The optional `/vms` grant below lets
the panel read guest details beyond the customer pool, but does not grant control.

Existing panel assignments need a manual check and reassignment after upgrading. Confirm the guest and its customer in Proxmox first; a matching VMID alone is not enough. Guests without Proxmox identity metadata remain unavailable until Proxmox provides it and an administrator verifies the assignment.

### Additional permissions for self-service provisioning

Only add these permissions when customers should be allowed to create servers:

```bash
pveum role add PanelGuestAudit --privs "VM.Audit"
pveum acl modify /vms --users panel@pve --roles PanelGuestAudit

pveum role modify PanelCustomer --append 1 \
  --privs "VM.Allocate VM.Clone VM.Config.CPU VM.Config.Memory VM.Config.Disk VM.Config.Cloudinit VM.Config.Options VM.Config.Network"

# Templates need only read and clone rights, not the customer role
pveum role add PanelTemplate --privs "VM.Audit VM.Clone"
pveum pool add templates
pveum pool modify templates --vms 9000,9001
pveum acl modify /pool/templates --users panel@pve --roles PanelTemplate

# Disk storage needs only datastore rights
pveum role add PanelStorage --privs "Datastore.AllocateSpace Datastore.Audit"
pveum acl modify /storage/VMStorage --users panel@pve --roles PanelStorage
```

Newly provisioned servers are automatically added to the pool defined by `PVE_POOL`.
The `/vms` audit grant lets the panel read guest details while a new guest is being created and has not joined its pool. It does not grant power or configuration rights.
A restore also creates the server's disks again, so `PanelStorage` needs
`Datastore.AllocateSpace` on the storage the server's disks are on.
Only grant `VM.GuestAgent.Unrestricted` if enabled features need guest commands.

### Rights per feature

Add only what you use. The **Setup check** reports some missing rights; it
cannot prove the full permission set is correct. Some features may need extra
read/config rights (for example `VM.Config.Options`, SDN or firewall read)
depending on your Proxmox version and panel features.

| Feature | Path | Role / privileges |
|---|---|---|
| Basics | `/pool/customers` | PanelCustomer: `VM.Audit VM.PowerMgmt VM.Console VM.Snapshot VM.Snapshot.Rollback VM.GuestAgent.Audit`¹ |
| Customers create servers | `/pool/customers` | PanelCustomer: `VM.Allocate VM.Clone VM.Config.CPU VM.Config.Memory VM.Config.Disk VM.Config.Cloudinit VM.Config.Options VM.Config.Network` |
| Read guest identities during creation | `/vms` | PanelGuestAudit: `VM.Audit` |
| Templates | `/pool/templates` | PanelTemplate: `VM.Audit VM.Clone` |
| Disk storage for new servers | `/storage/<disk storage>` | PanelStorage: `Datastore.AllocateSpace Datastore.Audit` |
| Containers from images (LXC) | `/storage/<image storage>` (e.g. `/storage/local`) | PanelImages: `Datastore.Audit` |
| Windows templates, Tailscale, Windows updates, file uploads | `/pool/customers` | `VM.GuestAgent.Unrestricted`¹ |
| Customer networks | `/sdn` (inherited by `/sdn/zones/<zone>`) | `SDN.Audit SDN.Allocate SDN.Use` |
| WireGuard VPN | `/vms/<gateway VMID>` | `VM.Audit VM.GuestAgent.Unrestricted`¹ |
| Backups | `/pool/customers`, `/storage/<backup storage>` | `VM.Backup VM.Config.HWType VM.Config.CDROM` · `Datastore.AllocateSpace Datastore.Audit` |
| Customer firewall checks | `/` and `/nodes/<node>`, each with `--propagate 0` | `Sys.Audit` (read-only) |

¹ Guest ownership requires Proxmox VE 9.2.33 or newer.

```bash
# Customer networks
pveum role add PanelNetwork --privs "SDN.Audit SDN.Allocate SDN.Use"
pveum acl modify /sdn --users panel@pve --roles PanelNetwork

# WireGuard gateway (VMID 150)
pveum role add PanelGateway --privs "VM.Audit VM.GuestAgent.Unrestricted"
pveum acl modify /vms/150 --users panel@pve --roles PanelGateway

# Required with CUSTOMER_NETWORKS=true: verify datacenter and host firewalls
pveum role add PanelAudit --privs "Sys.Audit"
pveum acl modify / --users panel@pve --roles PanelAudit --propagate 0
pveum acl modify /nodes/<node> --users panel@pve --roles PanelAudit --propagate 0
```

Full list with explanations: [Prepare Proxmox VE](website/docs/installation/proxmox.md).

---

## 2. Configure PVE Panel

```bash
git clone https://github.com/danielceinos/pve-panel.git
cd pve-panel
cp example.env .env
```

Generate `JWT_SECRET` with `openssl rand -base64 48`, then configure at minimum:

```env
PVE_URL=https://pve.example.com:8006
PVE_TOKEN_ID=panel@pve!panel
PVE_TOKEN_SECRET=your-token-secret
# Paste the output of: openssl rand -base64 48
JWT_SECRET=
# Servers you assign yourself stay blocked until you set this to true; see below
TRUST_ASSIGNED_NETWORKS=false
```

**Servers you assign yourself:** customers can see them, but not start them, open their
console or upload files, until you set `TRUST_ASSIGNED_NETWORKS=true`. With it you confirm
that these servers can reach neither other customers nor your internal networks. The panel
can't check that; see [Customer network isolation](#-customer-network-isolation).

**Certificate:** Proxmox signs its own certificate unless you installed another one. Copy
`/etc/pve/pve-root-ca.pem` from a Proxmox node to the panel and set `PVE_CA_FILE` to that file
([with Docker](website/docs/installation/docker.md), it also has to be mounted).

The panel refuses to start with an empty, short or placeholder `JWT_SECRET` and
never generates or replaces it for you. Changing it later signs everyone out and
makes stored two-factor and SMTP secrets unreadable; set those up again afterwards.

**With Docker**, go on with [Docker Compose](#docker-compose). **Without Docker**, install the
dependencies and create the first administrator:

```bash
npm ci
npm run user:create -- admin@example.com 'a-long-password' --admin
```

Start the application:

```bash
npm start
```

Development mode:

```bash
npm run dev
```

Default endpoints:

| Interface | Address | Exposure |
|---|---|---|
| Customer portal | `http://127.0.0.1:3000` | Localhost only by default |
| Admin portal | `http://127.0.0.1:3001` | Localhost only by default |

For production, put a reverse proxy on the same host in front of
`127.0.0.1:3000`, set `TRUSTED_PROXIES=127.0.0.1` (or the proxy's address), and
keep `COOKIE_SECURE=true`. For direct LAN access without a proxy, set `HOST` to
the private interface address (or `0.0.0.0` behind a firewall) and keep the port
closed on your router.

For local HTTP testing, set:

```env
COOKIE_SECURE=false
```

> ⚠️ Set `COOKIE_SECURE=true` again for production and serve the customer portal over HTTPS.

---

## 3. Assign a server and upload a file

1. In the admin portal, add a customer under **Customers** and assign a virtual machine to them under **Servers**.
2. Run the **Setup check**. It finds missing rights and blocked servers, and shows what to do.
3. Sign in to the customer portal as this customer, open the server and drop a file on its page.

If a server can't take files, its **Files** tab says why. It needs all of these:

| | |
|---|---|
| **Server** | A running virtual machine with the QEMU guest agent: installed in the server and switched on in Proxmox (**Options → QEMU Guest Agent**). Containers can't take files |
| **Right in Proxmox** | `VM.GuestAgent.Unrestricted` on the customer pool (step 1) |
| **Network** | For servers you assign: `TRUST_ASSIGNED_NETWORKS=true` (step 2) |

After every change in `.env`, restart the panel. With Docker, run `docker compose up -d` instead:
`docker compose restart` keeps the old settings.

---

## 🐳 Deployment

### Docker Compose

In the folder you cloned, with your settings in `.env` ([step 2](#2-configure-pve-panel)):

```bash
docker compose up -d --build
```

The customer panel port is published on `127.0.0.1:3000` only by default; the
admin port stays on `127.0.0.1:3001`. For direct LAN access without a reverse
proxy, set `PANEL_BIND` in `.env` to the host's LAN address (or `0.0.0.0` behind
a firewall), or keep the loopback binding and put a private reverse proxy in
front. The panel trusts forwarding headers only from addresses in
`TRUSTED_PROXIES` (empty by default); `ADMIN_TRUSTED_PROXIES` is separate.

Create the first administrator inside the container:

```bash
docker compose exec panel \
  npm run user:create -- admin@example.com 'a-long-password' --admin
```

Or, without a terminal, let the panel create it on first start:

```env
INITIAL_ADMIN_EMAIL=admin@example.com
INITIAL_ADMIN_PASSWORD=replace-me
```

Remove `INITIAL_ADMIN_PASSWORD` after the initial account has been created.

### Your own prebuilt image

This repository publishes no image. If you don't want to build the panel on the server or NAS,
let GitHub build the image in your own fork: see [Prebuilt image and Portainer](website/docs/installation/prebuilt-image.md).
The included workflow builds `amd64` and `arm64` images from `main` and release tags, with an SBOM and signed build provenance.

Then use one of these files:

| File | For |
|---|---|
| `deploy/docker-compose.yml` | Docker Compose, UGREEN Docker app (reads `.env`) |
| `deploy/docker-compose.portainer.yml` | Portainer stacks (reads the stack's variables) |

Both need your image in `PANEL_IMAGE`. For production, pin an exact release tag (or an image digest):

```env
PANEL_IMAGE=ghcr.io/<your GitHub name>/pve-panel@sha256:<reviewed-image-digest>
```

Replace the placeholder with the digest of a reviewed release containing the
required fixes. Do not deploy release 1.17.0 of the original project: it has known
vulnerabilities. Tags can move. Keep the previous pinned image for rollback. Then deploy:

```bash
docker compose up -d
```

These Compose and Portainer examples publish the customer panel on
`127.0.0.1:3000` only. For direct LAN access set `PANEL_BIND` to the host's LAN
address (or `0.0.0.0` behind a firewall), or use a private reverse proxy and
list its actual connecting address seen inside the container in `TRUSTED_PROXIES`.

### Portainer

Paste `deploy/docker-compose.portainer.yml` into **Stacks → Add stack → Web editor** and enter the settings under **Environment variables** (or load your `.env`).

> Portainer saves stack variables to `stack.env`. The Portainer file passes them into the container with `env_file: stack.env`; with `env_file: .env` the container would start without settings.

### HTTPS with Caddy

The repository includes a `Caddyfile` and a small Compose override that removes
the host-published panel port.

Set:

```env
PANEL_DOMAIN=panel.example.com
PANEL_PUBLIC_URL=https://panel.example.com
COOKIE_SECURE=true
```

Then start the HTTPS profile with the override:

```bash
docker compose -f docker-compose.yml -f docker-compose.caddy.yml --profile https up -d --build
```

Only Caddy publishes customer ports 80 and 443. The admin port remains on host
loopback. Caddy and the panel share a dedicated Compose network; do not attach
untrusted containers to it. Caddy gets a fixed address, and the override sets
`TRUSTED_PROXIES` to that address. Client addresses and the HTTPS scheme reach
the panel. If `172.30.0.0/24` clashes with an existing network, set a free
`PANEL_PROXY_SUBNET`, `PANEL_PROXY_CADDY_IP` and `PANEL_PROXY_PANEL_IP` as in
`example.env`. The trust setting follows the Caddy address automatically. The
override requires Docker Compose 2.24.4 or newer for `!override`.

Caddy handles certificate issuance and WebSocket proxying for the browser console.

### UGREEN NAS / UGOS Pro

PVE Panel can also run as a Docker project on compatible UGREEN NAS systems.

A typical deployment directory is:

```text
/volume1/docker/pve-panel
```

Copy the project and your `.env` into the directory and create a Docker Project in UGOS (**Docker → Project → Create**): see [UGREEN NAS](website/docs/installation/ugreen-nas.md).

Add the NAS's IP to the Proxmox `management` IPSet so the panel can reach the Proxmox API.

---

## 📦 Versions & updates

The running version is stamped into the image by the release workflow — nothing to edit by hand.

- **Admin portal:** version badge in the top bar (a dot = update available) and an **About** tab with version, commit, build date, uptime and update instructions
- **Customer portal:** the version number in the sidebar and on the Account page (`SHOW_VERSION_TO_CUSTOMERS=false` hides it)
- **Update check:** asks GitHub for the latest release of this repository, at most every 6 hours (`UPDATE_CHECK=false` turns it off)

### Publishing a release

```bash
npm version patch      # 1.1.0 -> 1.1.1  (fixes)
npm version minor      # 1.1.1 -> 1.2.0  (new features)
npm version major      # 1.2.0 -> 2.0.0  (breaking changes)
git push --follow-tags
```

`npm version` raises the version in `package.json`, commits it and creates the tag. The workflow then:

1. builds the image as `1.2.0`, `1.2`, `1` and moves `latest` to it
2. creates a **GitHub Release** with generated release notes
3. refuses to build if the tag and `package.json` disagree

Pushes to `main` without a tag build development versions such as `1.2.0-dev.a1b2c3d` and publish them as `edge` — they never replace `latest`.

| Image tag | Contains | Use it for |
|---|---|---|
| `latest` | the newest release | normal deployments |
| `1.4` / `1` | newest release of that line | updates within a version line only |
| `1.4.0` | exactly that release | fully pinned deployments |
| `edge` | the newest development build from `main` | testing only |

### Updating a deployment

Back up the database first. Then, in the folder of the panel:

| Deployment | Update |
|---|---|
| Docker Compose | `git pull && docker compose up -d --build` |
| Without Docker | `git pull && npm ci`, then restart the panel |
| Your own image, command line | `docker compose pull && docker compose up -d` |
| Your own image, Portainer | Stacks → your stack → **Update the stack** with *Re-pull image and redeploy* |

A folder cloned from the original project needs a few more steps: see [Coming from the original project](website/docs/administration/updates.md#coming-from-the-original-project).

Your data stays where it is; database changes are applied automatically at start.

---

## 👤 Server ownership

PVE Panel does not rely only on Proxmox permissions to determine which systems a customer can see.

Each assigned resource is tracked in the internal ownership database.

Before any per-server operation is sent to Proxmox, PVE Panel validates ownership.

```text
Request
  │
  ▼
Authenticated customer
  │
  ▼
Ownership lookup
  │
  ├── not owner ──► 404
  │
  └── owner
        │
        ▼
   Proxmox API
```

This applies to:

- status
- power operations
- snapshots
- usage data
- consoles
- deletion
- remote-access operations

---

## 🌐 Customer network isolation

PVE Panel can automatically create one private Proxmox SDN network for each customer.

**Before upgrading:** customer-created servers need the managed network and firewall
configuration below. Starts, restarts and restores fail closed if the checks cannot
be completed. Existing servers are not silently moved or repaired. Stop them and
have an administrator verify their NICs and firewall before restoring service.
Server host auto-start must be off; the panel cannot enforce checks during a host
reboot or an action performed directly in Proxmox. Check running guests separately.

When `CUSTOMER_NETWORKS=false`, customer creation, reinstall and starts are disabled
by default. Set `TRUST_EXTERNAL_NETWORKS=true` only when every template and
customer-created guest has independently enforced isolation, including IPv6.
This is a provider assertion, not a check by the panel.

Manually assigned servers are never moved to a customer VNet or reconfigured.
Their start, reboot, snapshot rollback, restore, console and file uploads are
blocked by default. Set `TRUST_ASSIGNED_NETWORKS=true` only after independently
isolating **every** assigned server and all networks it can restore or roll back
to, including IPv6.
This applies whether customer networks are enabled or not. Audit assignments and
reassignments before granting access. The panel cannot verify this assertion.

Enable it with:

```env
CUSTOMER_NETWORKS=true
```

Example:

```text
Customer 1
   │
   └── cu0001 ── 10.100.1.0/24 ──┐
                                   │
Customer 2                         ├── NAT ──► Internet
   │                               │
   └── cu0002 ── 10.100.2.0/24 ──┘
```

Each network receives:

- its own SDN VNet, with the customer's name as alias (e.g. `lena (example.com)`)
- dedicated `/24` subnet
- gateway
- DHCP
- NAT
- Proxmox firewall rules
- IP filtering
- MAC filtering
- inter-customer isolation

By default, customer workloads can access the public internet while private/internal networks are blocked.

Typical blocked ranges include:

```text
10.0.0.0/8
172.16.0.0/12
192.168.0.0/16
100.64.0.0/10
169.254.0.0/16
```

Each managed NIC must use the customer's VNet with the firewall enabled. The
panel checks each interface's IP filter, ordered firewall rules, datacenter and
host firewall settings and the host firewall service before starting. IPv6 and
NDP are disabled by the managed firewall. IPv4 DHCP is allowed; customer and VPN
ranges are always blocked across customers, even when the blocked list is changed.
DNS exceptions never override those ranges. The panel replaces the guest firewall
rules during provisioning and restore, so do not put custom rules there.

These checks read configuration and service state; they do not prove that the
kernel has applied every rule or monitor changes continuously. Administrators must
maintain the host firewall, ensure it has applied its rules, avoid out-of-band
network changes and monitor running guests. For independently isolated or public
networks, use the trust settings above only after a separate network review.
CUSTOMER_BLOCKED_NETS must also include every provider-internal IPv4 range not
covered by its defaults.

### Required SDN permissions

```bash
pveum role add PanelNetwork --privs "SDN.Allocate SDN.Audit SDN.Use"
pveum acl modify /sdn --users panel@pve --roles PanelNetwork
```

Install `dnsmasq` on the Proxmox host:

```bash
apt install dnsmasq
systemctl disable --now dnsmasq
```

### Host firewall

Set these up **before** enabling the datacenter firewall:

```bash
# Keep the Proxmox UI/API reachable for your admin network and the panel host
pvesh create /cluster/firewall/ipset --name management
pvesh create /cluster/firewall/ipset/management --cidr 192.168.50.0/24

# DHCP for customer networks — no source filter (requests come from 0.0.0.0)
pvesh create /cluster/firewall/rules --type in --action ACCEPT --proto udp --dport 67 --enable 1

# Ping to the host (blocked by default)
pvesh create /cluster/firewall/rules --type in --action ACCEPT --macro Ping --enable 1
```

The panel creates and maintains the necessary customer SDN objects when provisioning is enabled.

> **Important**
>
> Customer isolation depends on the Proxmox datacenter firewall and host firewall service being enabled. Grant read-only Sys.Audit on / and each host as shown above. Validate management access before enabling the firewall remotely. Locked out? From the console: `pvesh set /cluster/firewall/options --enable 0`.

---

## 🔐 Authentication

### Local authentication

PVE Panel supports traditional username/password authentication with secure server-side controls and rate limiting. Password sign-in can be switched off per portal once SSO works.

### Two-factor authentication

TOTP-based two-factor authentication is built in.

Compatible apps include:

- 1Password
- Microsoft Authenticator
- Google Authenticator
- Authy
- other RFC 6238-compatible authenticators

Features include:

- QR-code enrollment
- recovery codes
- forced 2FA per user
- administrator reset
- one-time use protection
- encrypted TOTP secrets

Locked out yourself? `npm run user:reset-2fa -- admin@example.com`

### Passkeys

Sign in with **fingerprint, face, device PIN or a security key** — no email, password or code. Phishing-resistant (WebAuthn/FIDO2).

- add, rename and remove passkeys under **Account**; synced passkeys and security keys work
- a passkey sign-in counts as two-factor (it satisfies required 2FA)
- needs a domain name over https (or `localhost`), not a bare IP address
- administrators can remove a user's passkeys (lost device)

Details: [Passkeys](website/docs/security/passkeys.md).

### MCP access

Connect AI assistants to the customer panel through the **Model Context Protocol** (Streamable HTTP).

- off by default; set `MCP_ENABLED=true` and restart to enable it
- create, list and revoke personal tokens under **Account → MCP access**; creation requires the panel password
- tokens default to read-only; write access must be explicitly selected
- tokens expire after at most `MCP_TOKEN_TTL_DAYS` days (1–90, default 30); older non-expiring tokens are revoked on upgrade
- administrators can remove customer tokens in the admin portal; password and security resets revoke tokens
- the token is shown once; only its SHA-256 hash is stored
- endpoint: `POST /mcp` on the customer portal, authenticated with `Authorization: Bearer <token>`
- tools cover servers, power actions, snapshots, backups, templates, tasks and the account
- tokens follow the same ownership rules, plan limits and audit log as the browser; the admin API is not exposed

Details: [MCP access](website/docs/features/mcp.md).

### OpenID Connect / SSO

PVE Panel supports OpenID Connect for both the customer and administrator portals.

Designed for standards-compliant providers such as:

- Keycloak
- Authentik
- Google Workspace
- Okta

The implementation is tested against a certified OpenID provider and uses:

- Authorization Code Flow
- PKCE (`S256`)
- `state`
- `nonce`
- discovery metadata
- ID-token validation (via the OpenID-certified `openid-client`)
- Pushed Authorization Requests (PAR) when the provider supports them
- optional verified-domain restrictions
- issuer + `sub` account binding

Example configuration:

```env
OIDC_ENABLED=true
OIDC_ISSUER=https://id.example.com/realms/example
OIDC_CLIENT_ID=pve-panel
OIDC_CLIENT_SECRET=replace-me

PANEL_PUBLIC_URL=https://panel.example.com
ADMIN_PUBLIC_URL=http://localhost:3001
```

Callback URLs:

```text
https://panel.example.com/api/auth/oidc/callback
http://localhost:3001/api/auth/oidc/callback
```

Only the panel needs to reach the provider (outbound HTTPS); the provider never connects to the panel.

> **Microsoft Entra ID** may not send `email_verified`. Do not disable
> `OIDC_REQUIRE_VERIFIED_EMAIL` to work around this: initial account linking
> uses email, and a domain allowlist does not prove that an identity owns a
> mutable email address. Use local sign-in with 2FA or a provider that sends a
> verified email claim. See [single sign-on](website/docs/security/single-sign-on.md).

Once SSO is validated, local password login can optionally be disabled independently for each portal.

---

## ✉️ Email & invitations

Email is configured in the **admin portal → Settings**, not in `.env`:

- SMTP server, port and encryption (**TLS**, **STARTTLS** or none for an internal relay)
- username and password — the password is stored **encrypted** and never shown again
- sender name and address
- the panel address used in links
- a **Send test email** button to verify everything end to end

Once email works, **Add a customer** offers **Send an invitation email**. Instead of a password chosen by the admin, the user receives:

- the panel address and their sign-in email
- a personal link to **set their own password**
- a note when 2FA is required or single sign-on is used

```text
Admin adds user ──► Invitation email ──► User opens link ──► Sets password ──► Signs in
                                          (single-use, 3 days)
```

Invitation links:

- work **once** and expire after **3 days**
- are stored only as a SHA-256 hash
- carry the token after `#`, so it never reaches server logs or `Referer` headers
- are replaced by **Resend invitation** (the old link stops working)

The customer list shows *Invitation pending* or *Invitation expired* until the user has set a password.

> Changing `JWT_SECRET` makes the stored SMTP password unreadable — enter it again in Settings afterwards.

---

## 💾 Server backups

Customers back up their servers to a **Proxmox Backup Server** (or any Proxmox backup storage) — and get single files back without restoring the whole server.

```text
Back up now ─┐                         ┌─ Restore (current state backed up first, re-isolated, started again)
Daily/weekly ─┴─ queue ─ vzdump ─ PBS ─┤
                                       └─ Browse files ─ download a file or a folder as .zip
```

- **Back up now**, **automatic daily/weekly backups** with rotation, **restore**, **delete**
- **Browse files** in a backup and download them — straight from the browser (needs PBS)
- limits per server (default and per customer); restores are checked against the customer's plan
- **privacy:** customers see only panel backups verified for their current server assignment
- provider backups and older backups without verifiable attribution stay provider-only
- the panel uses the Proxmox API only; it never holds PBS credentials
- by default, deleting a server retains its backups. Keep additional copies offsite that the panel cannot delete. Back up the panel database separately (see [Production hardening](website/docs/security/production-hardening.md))

Switch it on under **Settings → Backups** after adding the rights:

```bash
pveum role modify PanelCustomer --append 1 --privs "VM.Backup VM.Config.HWType VM.Config.CDROM"
pveum role add PanelBackup --privs "Datastore.AllocateSpace Datastore.Audit"
pveum acl modify /storage/pbs --users panel@pve --roles PanelBackup
```

Details: [Backups](website/docs/features/backups.md).

---

## 🪟 Windows updates

Customers install the latest Windows updates from the server page — **Updates** tab:

- security and critical updates (default), or all quality updates — never feature upgrades or previews
- optional **snapshot first**, so a bad update can be rolled back
- restarts automatically when needed (or waits for *Restart now*) and continues until Windows is up to date
- live progress and a list of installed updates; failures explained in plain words

Runs through the QEMU guest agent and Windows' own update API; respects WSUS/group policy. Switch it off under **Settings → Windows updates**.

Details: [Windows updates](website/docs/features/windows-updates.md).

---

## 📁 File uploads

Customers drop files anywhere on a server's page, and they land **inside the server**, in the folder they choose:

- works for Linux and Windows VMs through the QEMU guest agent — no network connection to the server needed
- progress per file, cancel, try again; goes on by itself after a lost connection
- asks before replacing files; a half-finished file never appears under its real name
- up to 1 GB per file (`UPLOAD_MAX_MB`, `0` = off); every upload is in the activity log
- not for containers (no guest agent); Red Hat, AlmaLinux and similar systems need a one-time setting

Extra right: `VM.GuestAgent.Unrestricted` on the customer pool. As for the console, the panel first checks the server's [network isolation](#-customer-network-isolation). Uploads write with administrator rights inside the server — switch them off if customers must not be administrators of the servers you assign.

Details: [File uploads](website/docs/features/file-uploads.md).

---

## ⏳ Server expiry

Opt-in end dates for **single customers or servers** — trials, test servers, courses:

```text
Reminders (7 / 1 days) ──► Expired: stopped ──► Grace period (14 days) ──► Deleted
                                    └─ one-click extension (admin, or customer once) ─┘
```

- per customer: *N days after creation* or *on a fixed date*; per server: set, extend or remove a date
- only **customer-created** servers are deleted automatically — servers you assigned are only stopped
- nothing is deleted without an email warning; deletions can be paused globally
- reminders, notices and a daily admin summary by email

Details: [Server expiry](website/docs/administration/expiry.md).

---

## 🩺 Setup check

**Admin → Setup check** checks whether Proxmox and the panel are set up the way the enabled features need — and says how to fix what isn't, usually with the exact `pveum`/`qm` command.

```text
✓ Connected to Proxmox VE 9.0.6
✕ Customer pool customers: 2 rights missing   → pveum role modify PanelCustomer --append 1 --privs "…"
✕ The datacenter firewall is off: customers are NOT isolated
! Template 9001 (Ubuntu 24.04): the guest agent is off  → qm set 9001 --agent enabled=1
```

| Group | Checks |
|---|---|
| Proxmox connection | reachable over https without redirects, token accepted, version, certificate verified (warning only in explicit dev/test mode), clock |
| Permissions | the token's rights on the pool, guest audit path, templates, storage, SDN and VPN gateway — only for features you use |
| Customer servers | assigned servers still exist and are in the pool |
| Templates | still a template, guest agent on, cloud-init drive, free space on the target storage |
| Customer networks | SDN zone with DHCP, VNets present, unapplied SDN changes, datacenter firewall, every customer server isolated |
| Remote access | WireGuard gateway answers, `VPN_ENDPOINT` resolves |
| Email · Security · Maintenance | email where features need it, `JWT_SECRET`, cookies, admin exposure, admins without 2FA, leftover `INITIAL_ADMIN_PASSWORD`, updates, database backups |

- **Read-only** — it never changes anything in Proxmox
- runs on demand and **automatically every day** (`SETUP_CHECK_HOURS`); administrators get an **email only when a problem is new**
- the tab shows the number of open problems

Details: [Setup check](website/docs/administration/setup-check.md).

---

## 🪟 Windows templates

Windows systems can be deployed without cloud-init.

The repository includes:

```text
docs/windows/unattend.xml
```

Recommended template workflow:

1. Install Windows.
2. Install VirtIO drivers.
3. Install the QEMU Guest Agent.
4. Enable the QEMU Guest Agent in Proxmox.
5. Configure the desired base applications and settings.
6. Ensure the network adapter uses DHCP.
7. Copy and customize `docs/windows/unattend.xml`.
8. Run Sysprep.
9. Shut down the VM.
10. Convert it to a Proxmox template without booting it again.

Example:

```cmd
copy unattend.xml C:\Windows\System32\Sysprep\unattend.xml

C:\Windows\System32\Sysprep\sysprep.exe ^
  /generalize ^
  /oobe ^
  /shutdown ^
  /unattend:C:\Windows\System32\Sysprep\unattend.xml
```

During provisioning PVE Panel can:

- wait for Windows setup to complete
- set the final Administrator password
- verify the password
- rename the computer
- force DHCP on network adapters
- validate that an address was received
- reboot the VM
- report provisioning failures to the customer

---

## 🐧 Linux templates

Linux provisioning uses cloud-init.

A template should contain:

- a cloud-init-compatible image
- a cloud-init drive
- DHCP networking
- optionally `qemu-guest-agent`

PVE Panel applies:

- hostname
- username/password
- SSH keys
- CPU
- memory
- network configuration
- disk expansion

---

## 📦 Container images (LXC)

Besides VM templates, customers can create **containers** straight from the images Proxmox downloads (*node → local → CT Templates*, e.g. `debian-13-standard`). Nothing to prepare.

- Offer an image in **Templates → Container images (LXC)**: name, disk storage, minimum disk, nesting
- always **unprivileged**; sign-in as `root` with password and/or SSH key
- joins the customer's private network and is **isolated like a VM** (firewall, IP and MAC filter)
- counted against the plan; resize, reinstall, snapshots, console, backups and restores work
- not for containers: Windows, file uploads, Tailscale and Windows updates through the panel (no guest agent)

Extra right: `Datastore.Audit` on the storage with the images (e.g. `/storage/local`).

Details: [Templates and container images](website/docs/guides/templates.md#container-images-lxc).

---

## 🔌 Remote access

PVE Panel supports multiple ways to reach customer systems without exposing Proxmox itself.

### Browser console

Customers can launch one-time console sessions directly from the panel.

Console sessions are:

- bound to the requesting user
- single-use
- short-lived
- proxied through PVE Panel

### WireGuard VPN

An optional central WireGuard gateway can provide remote access into each customer's private network.

```text
Laptop / Phone
      │
      │ WireGuard
      ▼
Public IP : UDP 51820
      │
      ▼
┌──────────────────┐
│ WireGuard Gateway│
└─────────┬────────┘
          │
          ├── Customer 1 VPN clients → Customer 1 VNet only
          └── Customer 2 VPN clients → Customer 2 VNet only
```

Customers can:

- add VPN devices
- download configuration files
- scan QR codes
- see connection state
- remove devices

Private keys are shown once and are not retained by the panel.

The gateway is prepared once with `docs/vpn/setup-gateway.sh` — see the [documentation](website/docs/networking/wireguard-vpn.md) for the routing and port-forward steps.

### Tailscale

When enabled, customers can connect individual servers to their own Tailscale account.

Supported modes:

- **Single server** — expose only that server through the customer's tailnet
- **Private-network gateway** — advertise the customer's private subnet through a Linux VM

PVE Panel installs and configures Tailscale through the QEMU Guest Agent.

The customer's Tailscale account itself is never managed by the panel.

---

## 🛡️ Security model

PVE Panel was designed so that giving customers self-service access does **not** mean giving them Proxmox access.

Key controls include:

- Dedicated Proxmox service account
- Restrictive custom Proxmox roles
- Resource pool scoping
- Application-level ownership validation
- Separate customer and admin HTTP servers
- Separate customer/admin sessions
- Weak or placeholder `JWT_SECRET` values stop startup (never auto-generated)
- Server-side session revocation on sign-out and account security changes
- Admin interface bound to localhost by default
- `httpOnly` session cookies
- `SameSite=Strict`
- Rate limiting
- Short-lived, user-bound console tickets
- User-bound task tracking
- Audit logging
- Optional TOTP 2FA
- Passkeys (WebAuthn) with required user verification
- Hashed personal access tokens for MCP
- OIDC with PKCE and token validation
- Customer-specific SDN isolation
- VM firewall enforcement (incoming and outgoing)
- IP and MAC filtering
- Restricted VPN routing
- Proxmox API token kept server-side
- No secrets in the container image

Session records and account security versions are added to the database on upgrade.
Users must sign in again. Changes to passwords, sign-in methods or administrator
rights revoke existing sessions. If a passkey or single sign-on is in progress
when an account security change occurs, the user may need to start over.

### Production hardening

Before giving customers access, follow the
[production hardening checklist](website/docs/security/production-hardening.md).
In short:

- Keep the admin portal on localhost, an SSH tunnel or a private VPN, isolated
  from customers and from shared Docker networks.
- Use a dedicated Proxmox user and token with least privilege: no `root@pam`,
  no broad admin role, separate template/storage roles, and independently
  reviewed effective permissions.
- Require 2FA for administrator password sign-in, or tested SSO with MFA;
  remove `INITIAL_ADMIN_PASSWORD`.
- Keep independent, retained/immutable backups of both customer VMs and the
  panel database, and store `JWT_SECRET` and other recovery secrets separately.
  Test restores regularly.
- Pin the deployed container image to an exact release, and update on purpose.

### TLS to Proxmox

Production and native installs require an `https://` `PVE_URL` with certificate
verification. Use a trusted Proxmox certificate or provide the CA that signed it:

```env
PVE_URL=https://pve.example.com:8006
PVE_CA_FILE=/app/certs/pve-root-ca.pem
PVE_VERIFY_TLS=true
```

The API calls and the browser console WebSocket use the same URL, certificate
checks and CA. Redirects are not followed, so the API token is only sent to
`PVE_URL`.

Plain `http://` and `PVE_VERIFY_TLS=false` are refused unless `NODE_ENV` is
`development` or `test` **and** `PVE_ALLOW_INSECURE=true` is set. The default is
fail closed, including when `NODE_ENV` is unset. Never use that opt-in on a real
deployment. Unset `NODE_TLS_REJECT_UNAUTHORIZED=0` as well; it disables TLS
verification globally and is refused outside explicit development/test mode.

If an existing installation used HTTP or disabled verification, switch to HTTPS,
remove the insecure setting, and use the CA that signed the certificate. The
host in `PVE_URL` must match the certificate. For Docker, mount the CA file into
the container before setting `PVE_CA_FILE` to its path inside the container.
`PVE_CA_FILE` replaces the default trusted CAs for the Proxmox connection.

---

## 🔒 Admin interface

The administrator portal listens on localhost by default:

```text
127.0.0.1:3001
```

Access it securely through SSH:

```bash
ssh -L 3001:127.0.0.1:3001 you@panel-host
```

Then browse to:

```text
http://localhost:3001
```

If the admin interface is exposed on another interface, protect it with network-level access controls.

In Docker, the admin server listens on all interfaces inside the container.
Publish port `3001` only on `127.0.0.1` (or a private VPN address) of the host,
and keep the panel on a dedicated Docker network, not a shared network with
untrusted containers. Customers and customer servers must not be able to reach
the admin port, the Docker host's services, or the Proxmox management network.
See [Production hardening](website/docs/security/production-hardening.md).

---

## 🔁 Reverse proxy

The customer portal can be placed behind an existing reverse proxy.

The panel ignores `X-Forwarded-For`, `X-Forwarded-Host` and `X-Forwarded-Proto` unless the connecting
address is listed in `TRUSTED_PROXIES` (comma-separated IP addresses or CIDRs;
empty by default). Add only your proxy's address, for example `127.0.0.1` for a
native NGINX on the same host. The admin port has its own `ADMIN_TRUSTED_PROXIES`
list. Do not add broad ranges such as `0.0.0.0/0`. Keep the panel port on
loopback or a private interface and publish only the reverse proxy.
Trusting loopback also trusts every local process that can connect. For Docker,
the peer address seen by the container can be a Docker gateway, not 127.0.0.1;
check it before configuring trust. Do not trust a shared gateway if direct
clients can arrive through it. Use a dedicated proxy network instead.

WebSocket upgrades are required for the integrated console.

Example NGINX configuration:

```nginx
server {
    listen 443 ssl http2;
    server_name panel.example.com;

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

With that native NGINX set:

```env
TRUSTED_PROXIES=127.0.0.1
COOKIE_SECURE=true
```

---

## 📦 Backups

The application database lives in the persistent Docker volume.

Create a consistent backup:

```bash
docker compose exec panel npm run db:backup
```

Copy backups from the container:

```bash
docker compose cp panel:/app/data/backups ./backups
```

Keep an independent copy off the panel host (retention, immutable/object-locked
or write-once storage) and store the matching `JWT_SECRET` separately in a
secure secret store. A database backup cannot decrypt stored 2FA/SMTP secrets
without it. Test a restore on a separate instance regularly. Customer VM backups
in Proxmox/PBS are separate: keep an independent copy and restore test for
those too. Full checklist: [Production hardening](website/docs/security/production-hardening.md).

---

## 🧰 Useful CLI commands

Create an administrator:

```bash
npm run user:create -- admin@example.com 'a-long-password' --admin
```

Create a customer (optionally requiring 2FA):

```bash
npm run user:create -- customer@example.com 'another-long-password' --require-2fa
```

Assign an existing VM or container:

```bash
npm run vm:assign -- 101 customer@example.com "Web server"
```

Reset 2FA:

```bash
npm run user:reset-2fa -- admin@example.com
```

Backup the database:

```bash
npm run db:backup
```

---

## 🔧 Branding

Change the product name through `.env`:

```env
PANEL_NAME=PVE Panel
```

The configured name is used on:

- sign-in pages
- navigation
- browser titles
- customer portal
- administrator portal
- the authenticator app entry for 2FA
- emails sent by the panel (colors follow the color scheme)

### Color schemes

The panel uses a calm, document-like "paper" design (after the [Basecamp analysis on getdesign.md](https://getdesign.md/basecamp/design-md), see [`DESIGN.md`](DESIGN.md)): white sheets on a faintly tinted paper, one ink color for text and a single action color.

Five color schemes — **Harbor** (blue on mint paper, default), **Forest** (green on sky), **Ember** (orange on peach), **Orchid** (violet on lilac), **Graphite** (teal on grey) — each with a light and dark variant. Set in **Settings → Appearance** for everyone: admin interface, customer portal, sign-in pages and emails.

The fonts (Inter and JetBrains Mono) are served by the panel itself, so no page loads anything from Google Fonts or other third parties.

![Color schemes](docs/screenshots/color-schemes.png)

### Logo

Both portals show the PVE Panel logo next to the product name — on the sign-in pages, in the sidebar and in the admin bar — and use it as the browser tab and home screen icon. The letter follows the color scheme, so the logo fits every scheme in light and dark mode.

To use **your own logo** instead (for example with your own `PANEL_NAME`), put `logo.svg` (or `logo.png` / `logo.webp`) into the branding folder (see below). It replaces the logo in both portals and in the browser tab. A square or slightly wide image works best; it's shown 28–32 px high.

### Own OS icons

Windows and Linux servers are shown with neutral built-in glyphs. To use your own icons, place any of these files in the branding folder:

```text
os-windows.svg   os-linux.svg     (or .png / .webp)
```

The folder is `BRANDING_DIR` (default `data/branding/` next to the database). With Docker, mount it:

```yaml
volumes:
  - ./branding:/app/branding:ro
```

```env
BRANDING_DIR=/app/branding
```

Only these file names (`logo.*`, `os-windows.*`, `os-linux.*`) are served, with a strict sandbox policy. Make sure you're allowed to use the images you add.

---

## 📂 Project structure

```text
.
├── src/
│   ├── server.js
│   ├── config.js
│   ├── db.js
│   ├── pve.js
│   ├── auth.js
│   ├── bootstrap.js
│   ├── provision.js
│   ├── network.js
│   ├── windows.js
│   ├── cleanup.js
│   ├── tailscale.js
│   ├── totp.js
│   ├── passkeys.js
│   ├── mcpTokens.js
│   ├── expiry.js
│   ├── setupcheck.js
│   ├── appearance.js
│   ├── winupdate.js
│   ├── backups.js
│   ├── containers.js
│   ├── oidc.js
│   ├── vpn.js
│   ├── agent.js
│   ├── uploads.js
│   ├── uploadscripts.js
│   ├── version.js
│   ├── mail.js
│   ├── invite.js
│   ├── secrets.js
│   └── routes/
│       ├── vms.js
│       ├── uploads.js
│       ├── console.js
│       ├── vpn.js
│       ├── mcp.js
│       └── admin.js
│
├── web/
│   ├── customer/
│   ├── admin/
│   └── shared/
│
├── docs/
│   ├── screenshots/
│   ├── windows/
│   │   └── unattend.xml
│   └── vpn/
│       └── setup-gateway.sh
│
├── scripts/
├── test/               # unit, API and browser tests, simulated Proxmox
├── deploy/
│   ├── docker-compose.yml
│   └── docker-compose.portainer.yml
│
├── website/            # documentation website (Docusaurus)
│
├── .github/
│   ├── workflows/docker-publish.yml
│   ├── workflows/docs.yml
│   ├── workflows/test.yml
│   ├── workflows/codeql.yml
│   ├── dependabot.yml
│   └── release.yml
├── Dockerfile
├── docker-compose.yml
├── docker-compose.caddy.yml
├── Caddyfile
├── example.env
├── LICENSE
└── package.json
```

---

## 🔌 API overview

### Customer API

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/api/vms` | List owned servers |
| `GET` | `/api/vms/:vmid` | Server details and live status |
| `POST` | `/api/vms/:vmid/power/:action` | Power operations |
| `GET` | `/api/vms/:vmid/rrd` | Usage metrics |
| `GET/POST` | `/api/vms/:vmid/snapshots` | List or create snapshots |
| `POST` | `/api/vms/:vmid/snapshots/:name/rollback` | Roll back snapshot |
| `DELETE` | `/api/vms/:vmid/snapshots/:name` | Delete snapshot |
| `POST` | `/api/vms/:vmid/console` | Create console session |
| `GET (WS)` | `/api/console/:session` | Console WebSocket |
| `GET` | `/api/account` | Limits, usage, network, panel version |
| `GET` | `/api/templates` | Available templates |
| `POST` | `/api/vms` | Provision a server |
| `POST` | `/api/vms/:vmid/reinstall` | Reinstall a self-created server from a template |
| `POST` | `/api/vms/:vmid/resize` | Change CPU cores, memory and disk within the plan |
| `POST` | `/api/vms/:vmid/extend` | Extend an expiring server (once, if allowed) |
| `GET/POST` | `/api/vms/:vmid/updates` | Windows updates: status / start |
| `DELETE` | `/api/vms/:vmid` | Delete a self-created server |
| `GET` | `/api/vpn` | VPN state |
| `POST` | `/api/vpn/devices` | Add VPN device |
| `DELETE` | `/api/vpn/devices/:id` | Remove VPN device |
| `GET/POST/DELETE` | `/api/vms/:vmid/tailscale` | Manage Tailscale |
| `GET/POST` | `/api/vms/:vmid/uploads` | File uploads: suggested folder and limits / start |
| `PUT/POST` | `/api/vms/:vmid/uploads/:id/:n` | Send a block of a file / finish the file |
| `DELETE` | `/api/vms/:vmid/uploads/:id` | End an upload |
| `GET/POST` | `/api/account/2fa/...` | Manage 2FA |
| `GET/POST/PATCH/DELETE` | `/api/account/passkeys/...` | Manage passkeys |
| `GET/POST` | `/api/account/mcp-tokens` | List or create MCP tokens |
| `DELETE` | `/api/account/mcp-tokens/:id` | Revoke an MCP token |
| `POST` | `/mcp` | MCP server (Bearer token; opt-in) |
| `POST` | `/api/auth/passkey/options`, `/api/auth/passkey/verify` | Sign in with a passkey |
| `POST` | `/api/invite/check`, `/api/invite/accept` | Invitation link: check it, set the password |

The administrator API is available only through the administrator server and an authenticated admin session. `GET /healthz` reports liveness for Docker and monitoring.

---

## ⚙️ How provisioning works

```text
1. Customer selects template and sizing
                 │
                 ▼
2. Quotas and permissions are validated
                 │
                 ▼
3. A free VMID is reserved
                 │
                 ▼
4. Full clone is created
                 │
                 ▼
5. CPU / RAM / disk / network are configured
                 │
                 ▼
6. Guest-specific setup runs
      ┌──────────┴──────────┐
      │                     │
      ▼                     ▼
 Linux / cloud-init     Windows / QGA
      │                     │
      └──────────┬──────────┘
                 ▼
7. Readiness is verified
                 │
                 ▼
8. Server becomes available to the customer
```

Only one provisioning job per customer can run at a time.

### Reinstall

Customers can start a self-created server fresh from any offered template that fits its disk:

- everything on the disk is erased, **including all snapshots** (and a Tailscale connection)
- name, VM ID, size and **MAC address** stay — so DHCP usually hands out the same IP
- the server stays in the customer's private network; isolation rules are re-applied
- new sign-in details are chosen like at creation; Windows ⇄ Linux switches are possible
- confirmed by typing the server name; a failed reinstall can simply be retried

Servers assigned by an administrator cannot be reinstalled by customers.

### Resize

Customers can change the size of self-created servers within their plan:

| Resource | How it changes |
|---|---|
| CPU cores, memory | Saved immediately; a running server uses them after a **restart from the panel** (optional right away) |
| Disk | **Grow only**, applied immediately — Linux cloud images expand at the next boot, Windows drive `C:` is extended by the panel |

- the plan check counts **pending** changes too, so resizing several running servers can't exceed the plan
- the server page shows *Size change waiting for a restart* until the change is active
- Windows needs at least 2 GB of memory; disks can never shrink

If provisioning fails, the customer receives a visible failure state instead of a permanently spinning setup process.

---

## 🧪 Recommended validation

Before giving users access, validate the deployment on a real Proxmox cluster
with at least two disposable test customers and test servers. Do not run
destructive checks on live customer systems. Full acceptance checklist:
[Production hardening](website/docs/security/production-hardening.md).

Confirm that:

- Customer A cannot see or control Customer B's servers
- Reassigning a test server from A to B removes A's access and gives B access
- Customer A cannot access Customer B's network or B's servers
- Customer workloads cannot access internal management networks or the panel host's admin port
- Public internet access works where intended
- Browser consoles are customer-bound
- VPN devices can reach only their assigned customer network
- Backups respect ownership/reassignment privacy, restore correctly, and keep isolation
- Independent backup copies exist and a test restore works; panel database backup + `JWT_SECRET` restore separately
- Admin port `3001` is not publicly reachable, and admin sign-in requires a strong factor
- OIDC and 2FA behave as expected
- Proxmox API permissions are limited to the intended resources, with no root/broad-admin warning

The **Setup check** helps identify configuration problems, but does not prove
permissions or isolation. Verify every applicable acceptance criterion yourself.

---

## 🧪 Automated tests

Every change is tested on GitHub; releases are only published when all tests pass.

| Layer | Covers |
|---|---|
| Unit | 2FA (RFC 6238 vectors), secret encryption, SSO account rules, guest agent handling |
| Passkeys | registration and sign-in with a software authenticator; phishing origin, missing user verification, forged signature, replayed counter |
| MCP | personal tokens, Bearer auth, JSON-RPC methods, ownership and plan checks on tools |
| Expiry | rules, reminders, stop, self-extension, grace period, deletion, and the safety rules |
| Windows updates | checks, snapshot, progress, restarts in between, waiting for a restart, error messages, background tracking |
| File uploads | contents, names, permissions, replacing, cancelling, lost connections, full disks, files in use; real drag events in the browser |
| API | the real panel against a simulated Proxmox: sign-in & 2FA, ownership, provisioning, networks, plan limits, reinstall, resize, email & invitations, VPN, Tailscale, customer deletion |
| Browser | Playwright: sign-in, overview, server page, creating a server, admin views |

Plus **CodeQL** code scanning on every change and weekly.

```bash
npm test            # unit + API tests
npm run test:e2e    # browser tests (after: npx playwright install chromium)
```

Details: [Tests and quality](website/docs/reference/testing.md).

---

## 🗺️ Roadmap

Potential future improvements include:

- Cross-node placement
- Customer-managed firewall rules
- Additional lifecycle automation
- PostgreSQL support for multi-instance deployments
- More quota and billing-oriented functionality

Contributions and ideas are welcome through Pull Requests.

---

## 🤝 Contributing

Contributions are welcome.

A typical workflow:

```bash
git clone https://github.com/danielceinos/pve-panel.git
cd pve-panel
git checkout -b feature/my-feature
```

After making your changes, run the tests (`npm test`, and `npm run test:e2e` for UI changes):

```bash
git add .
git commit -m "Add my feature"
git push origin feature/my-feature
```

Then open a Pull Request.

---

## 🐛 Issues & feature requests

This repository has no issue tracker. Send fixes and ideas as a [Pull Request](https://github.com/danielceinos/pve-panel/pulls).
If a problem also occurs in the original project, report it in [its issue tracker](https://github.com/sebastianflint/pve-panel/issues).

When reporting a problem, useful information includes:

- Proxmox VE version
- deployment method
- PVE Panel version / commit (admin portal → About)
- browser
- relevant container/application logs
- the reason shown in the Activity tab, if any
- exact error message
- steps to reproduce

Never include API tokens, passwords, OIDC secrets or other credentials in an issue.

---

## ⚠️ Project status

PVE Panel directly controls virtualization, networking, guest provisioning and remote-access functionality.

Large parts of the project were written with AI assistance (see [AI-assisted development](#-ai-assisted-development)).

Before using it in a production or internet-facing environment:

- review the code
- review Proxmox permissions
- test customer isolation
- use TLS
- protect the admin interface
- back up the database
- validate firewall rules
- keep Proxmox, Node.js and dependencies up to date

---

## 📄 License

PVE Panel is released under the **[MIT License](LICENSE)** — © 2026 Sebastian Flint.

You may use, copy, modify, distribute and sell it, also in commercial and closed-source setups, as long as the copyright notice and the license text stay included. The software comes **without any warranty**: you run it at your own risk (see *Project status* above).

Third-party components keep their own licenses (MIT, ISC, BSD, Apache-2.0, BlueOak-1.0.0 and others; the browser console noVNC is MPL-2.0). Details: [License](website/docs/about/license.md).

---

<div align="center">

### Built for self-service Proxmox environments

Give customers the controls they need — while keeping the hypervisor, credentials and other customers out of reach.

[📦 Source code](https://github.com/danielceinos/pve-panel) ·
[Original project](https://github.com/sebastianflint/pve-panel) ·
[📘 Documentation](website/docs/intro.md)

</div>
