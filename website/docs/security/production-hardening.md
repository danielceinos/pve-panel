---
title: Production hardening
sidebar_position: 5
---

Before customers use a real deployment, treat this page as the acceptance
checklist. The automated tests use a simulated Proxmox and cannot prove that
your network, firewall, Proxmox permissions or backups are right.

Use disposable test customers and test servers. Do not run destructive checks
on live customer systems.

## Keep the admin portal private

- Leave `ADMIN_HOST` on `127.0.0.1` (the default). Open the admin portal through
  an SSH tunnel, `ssh -L 3001:127.0.0.1:3001 you@panel-host`, or a private VPN
  address.
- Never publish port `3001` on the public internet. Do not put the admin portal
  behind the customer reverse proxy or Caddy.
- If you bind the admin portal to a LAN or VPN address, allow only your admin
  network in the host firewall, excluding customer networks and VPN clients.
- Inside Docker, the admin server listens on all interfaces in the container.
  Publish `3001` only on `127.0.0.1` (or a private VPN address) of the host.
  Keep the panel on a dedicated Docker network. Do not attach it to a shared
  Docker network with untrusted containers or customer workloads.
- Customers and customer servers must not reach the admin port, the Docker
  host's services, the Proxmox UI/API/SSH, or any management network. Keep
  `CUSTOMER_NETWORKS=true`, the Proxmox datacenter firewall on, and
  `CUSTOMER_BLOCKED_NETS` covering every internal range.
- Add a separate network rule that blocks traffic from customer servers to other
  customers and to management networks. The panel checks Proxmox configuration
  and the firewall service, but the host can apply guest rules after a delay.
  Your separate control must hold even while a guest is starting or being restored.
- Require a unique long password and 2FA for all administrators when password
  sign-in is enabled. A passkey alone does not protect a separate password
  sign-in. Test SSO and its MFA policy before disabling admin password sign-in.
  Remove `INITIAL_ADMIN_PASSWORD`. Never share an administrator account.

## Use a dedicated, least-privilege Proxmox account

- Use a dedicated user such as `panel@pve` and its API token. Never use
  `root@pam`, an administrator role, or a token with `Sys.Modify`,
  `Permissions.Modify`, `User.Modify` or `Sys.PowerMgmt` on `/`.
- The example in [Prepare Proxmox VE](../installation/proxmox.md) uses
  `--privsep 0`: the token inherits the user's rights. Keep the token secret
  private. If you use privilege separation (`--privsep 1`),
  remember that Proxmox computes the token's effective permissions as the
  intersection of the user's and the token's ACLs. Grant each role to the user
  (or group) and also to the token with `--tokens 'panel@pve!panel'`. Check
  both with `pveum user permissions` and `pveum user token permissions`.
- Give only the rights for the features you enable. Use the **Setup check** as
  a starting point, not proof that all permissions are correct or sufficient.
  Review effective ACLs and validate enabled features. Privilege names and needed
   rights can change with versions and features (for example `VM.GuestAgent.*`
   and read-only rights for SDN and firewall checks).
- Keep roles separate:
  - `PanelCustomer` on `/pool/customers`;
  - `PanelTemplate` with only `VM.Audit VM.Clone` on `/pool/templates`;
  - `PanelStorage` (or `PanelBackup`) with datastore rights on storage;
  - `PanelNetwork` on `/sdn`;
  - `PanelGateway` on the WireGuard gateway VM;
  - `PanelAudit` with `Sys.Audit` on `/` (not inherited), when needed for
    firewall checks or enabled networking features.
  Do not give the full customer role on templates or storage.
- Put customer servers in the dedicated pool (`PVE_POOL`) and templates in the
  templates pool. Review inherited and direct ACLs: a server outside the pool
  can still be accessible if another ACL grants access.
- Set an expiry date on the API token if your Proxmox policy supports it, and
  rotate it deliberately.

## Real Proxmox acceptance checks with two test customers

Run these on a real Proxmox cluster with two disposable customers (A and B) and
disposable test servers. Run them before go-live and after major changes.
Record who checked each item and when. If any applicable criterion fails or
cannot be checked, do not go live until it is resolved.

| Area | Acceptance criterion |
|---|---|
| Ownership | A sees only A's servers. A cannot open or control B's server by URL or API, and old links stop working. |
| Reassignment | Assign a test server from A to B. A loses access immediately; B can see and control it. Assign it back. The activity log records both changes. |
| Backup privacy | A cannot see, browse, download, restore or delete B's backups, including after a VM ID is reused or a server is reassigned. Backups with uncertain ownership stay inaccessible to customers but available for administrator recovery. |
| Network isolation | With customer networks and the datacenter firewall on, A's server cannot reach B's server or network, the Proxmox management network, the panel host's admin port, or any internal range. Intended internet access works. |
| VPN | A's VPN device reaches only A's network and A's servers. B's network is not reachable. Removing the device ends access. |
| Backups | A backup restores successfully and keeps isolation. Deleting a server follows the configured keep-backups setting. Independent copies exist and a test restore works. |
| Admin access | Port `3001` is not reachable from the internet or customer networks. Admin sign-in requires the configured strong factor (2FA, passkey or trusted SSO). |
| Proxmox rights | Review effective user and token ACLs for enabled features and unintended access; check the Setup check findings independently. |

Run **Setup check** after changes, but do not treat a green result as a security
guarantee. It cannot prove permissions, host firewall rules, Docker network
isolation, backup privacy or reachability are correct.

For backup ownership checks that rely on Proxmox `uid` and `rtime` metadata,
use at least Proxmox VE manager 9.2.33 on every relevant node. Older versions
may not expose reliable metadata. Preserve legacy or uncertain backups for
administrators; do not make them visible to customers without verified ownership.

## Backups and recovery that do not depend on the panel

The panel database is the source of truth for accounts, ownership, limits,
settings, encrypted 2FA and SMTP secrets, and backup records. Customer VM
backups do not replace it, and a database backup does not replace customer VM
backups.

- Back up the SQLite database regularly while the panel runs:
  `docker compose exec panel npm run db:backup` (or `npm run db:backup` on a
  native install). Copy the result off the panel host to storage the panel
  cannot delete or overwrite.
- Keep the matching `JWT_SECRET` and other recovery secrets (`.env`, Proxmox
  token, OIDC client secret, SMTP settings) in a separate secure secret store
  or offline vault. A database backup alone cannot decrypt stored 2FA or SMTP
  secrets if `JWT_SECRET` is lost. Do not store the secret in the same backup
  archive.
- Use retention and immutability: versioned, object-locked or write-once
  storage, offsite copies, restricted delete rights, and a documented retention
  period. A compromised panel must not be able to erase every copy.
- Test a restore on a separate temporary instance at least every quarter and
  after major upgrades. Isolate it from live Proxmox, SMTP and customer
  networks, and disable scheduled jobs; use only a test environment and test
  credentials. Restore the database, supply the matching `JWT_SECRET`, start
  the panel, sign in as admin, check users, servers and settings, and confirm
  an encrypted secret can be used. Never restore over the live database.
- For customer VM backups (PBS or backup storage), keep copies independent of
  the panel and Proxmox host too: a separate PBS or offsite target, a
  retention/prune policy, protected or immutable backups where available, and
  periodic restore tests. Check **Keep backups of deleted servers** under
  **Settings → Backups**. It is on by default for new installations.
- Back up the Proxmox configuration and the reverse proxy/TLS configuration as
  well. Keep restore instructions where you can reach them without the panel.

## Pin the deployed image and update deliberately

- In production, select a reviewed release containing the required security
  fixes and pin its image digest in `PANEL_IMAGE`. Avoid `latest` and `edge`;
  tags can move. Do not deploy release 1.17.0 of the original project: it has
  known vulnerabilities.
- Verify the image attestation
  (`gh attestation verify oci://ghcr.io/<owner>/pve-panel:<tag> --owner <owner>`)
  and keep the previous pinned image for rollback.
- Update on purpose after reading release notes, then repeat the acceptance
  checks above. Keep the host, Docker, Proxmox, Node.js (native installs) and
  reverse proxy patched.
