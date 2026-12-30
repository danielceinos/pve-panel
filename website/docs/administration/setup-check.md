---
title: Setup check
sidebar_position: 6
---

The **Setup check** tab in the admin interface checks whether Proxmox and the panel
are prepared the way your enabled features need it. Every finding explains what is
wrong and how to fix it — usually with the exact command to run on a Proxmox node.

It can help diagnose configuration problems and is worth running after changes.
It cannot establish that customers are isolated or that all permissions are
correct. Follow the [production checklist](../security/production-hardening.md)
and verify the deployment independently.

## What it checks

Only what you use is checked: rights for creating servers only when templates are
offered, SDN only with `CUSTOMER_NETWORKS=true`, the gateway only with `VPN_ENABLED=true`.

| Group | Checks |
|---|---|
| **Proxmox connection** | Proxmox is reachable over `https://` without following redirects and accepts the token (a TLS error points to `PVE_CA_FILE`), the Proxmox version, whether the certificate is verified (a warning only in explicit development/test mode), and whether the clocks agree (a wrong clock breaks two-factor codes). |
| **Permissions of the API token** | The token's effective rights on the customer pool, `/vms` for creation, offered templates, storage, `/sdn`, and the VPN gateway. Also warns about broad administrator rights. Guest ownership requires Proxmox VE 9.2.33 or newer on every node. |
| **Customer servers** | Whether assigned servers are visible in Proxmox, still have the same guest identity, and are in the configured pool when the token can verify its membership. Also reports servers you assigned that stay blocked until you set `TRUST_ASSIGNED_NETWORKS=true`. |
| **Templates** | Every offered template is still a template, has the guest agent enabled, has a cloud-init drive (Linux), and its target storage is active with enough free space. |
| **Customer networks** | Some SDN, firewall and customer-created server settings, including network card firewall flags and panel rule presence. This does not prove isolation. |
| **Remote access** | The WireGuard gateway answers through the guest agent, and `VPN_ENDPOINT` resolves. |
| **Email** | Email is set up where features rely on it (e.g. expiring servers are never deleted without a warning email). |
| **Security** | Checks `JWT_SECRET` for known weak values, plus settings for cookies, admin access, administrator sign-in, `INITIAL_ADMIN_PASSWORD` and passkeys. The panel also rejects known weak signing secrets at startup. These checks do not prove admin network isolation. |
| **Updates and backups** | A newer release is available; how old the newest `npm run db:backup` is. |

Each result is one of:

| Mark | Meaning |
|---|---|
| ✓ OK | this check found no problem; other checks may still be needed |
| ✕ Error | a problem was found |
| ! Warning | works, but is risky or will fail in some cases |
| *i* Note | for your information (e.g. "WireGuard VPN is off") |
| – Not checked | the panel can't see this part; the result says which (read-only) right would let it |

## Read-only

The setup check never changes anything. It only reads from the Proxmox API, plus
`wg show` on the VPN gateway. The commands under **How to fix** are for you to run.

## Reading the datacenter firewall

Customer isolation only works while the **datacenter firewall** is on. Reading that
setting needs `Sys.Audit` on `/`, so without it this check shows *Not checked*.
Some networking features may also require this permission. To let the panel see
the firewall, give it
this read-only right (not inherited by anything below `/`):

```bash
pveum role add PanelAudit --privs "Sys.Audit"
pveum acl modify / --users panel@pve --roles PanelAudit --propagate 0
```

:::warning Before switching the datacenter firewall on
Its default for incoming traffic is DROP. Allow your management access first (port
8006 and SSH from your admin network), or you can lock yourself out of Proxmox.
:::

## Automatic checks and email alerts

The check also runs **automatically**: a minute after the panel starts, then every
24 hours. When an automatic run finds a problem that wasn't there before (or got
worse, from warning to error), every administrator gets **one email** listing only
the new problems. Problems that stay are not emailed again; one that is fixed and
comes back later is.

- needs [email](./email-invitations.md) to be set up
- switch the emails off with *Email administrators about new problems* on the tab
- change the interval in `.env`; `0` runs the check only when you open the tab

```bash
SETUP_CHECK_HOURS=24
```

The tab shows the number of open errors and warnings, so problems are visible even
without email. Each manual run is recorded in the activity log.
