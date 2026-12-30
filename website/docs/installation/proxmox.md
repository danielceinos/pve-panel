---
title: Prepare Proxmox VE
sidebar_position: 1
---

Run these commands on any cluster node. They create a dedicated user with only the
rights the panel needs. Start with **the basics**, then add the sections for the
features you use. The [Setup check](../administration/setup-check.md) in the admin
interface checks some rights and suggests commands for missing ones; review its
suggestions and verify effective rights independently.

Do not use `root@pam` or an administrator role. Add only the rights for the
features you enable. Some features may need extra read/config rights (for
example `VM.Config.Options`, SDN or firewall read) depending on version. Verify
them against your Proxmox version and enabled features.

## Overview

| Feature | Path in Proxmox | Role (privileges) |
|---|---|---|
| **Basics** (always) | `/pool/customers` | PanelCustomer: `VM.Audit VM.PowerMgmt VM.Console VM.Snapshot VM.Snapshot.Rollback` + guest agent read¹ |
| Customers create servers | `/pool/customers` | + `VM.Allocate VM.Config.CPU VM.Config.Memory VM.Config.Disk VM.Config.Cloudinit VM.Config.Options VM.Config.Network` |
| Read guest identities during creation | `/vms` | PanelGuestAudit: `VM.Audit` |
| Templates | `/pool/templates` | PanelTemplate: `VM.Audit VM.Clone` |
| Disk storage for new servers | `/storage/<disk storage>` | PanelStorage: `Datastore.AllocateSpace Datastore.Audit` |
| Containers from images (LXC) | `/storage/<image storage>`, e.g. `/storage/local` | PanelImages: `Datastore.Audit` (plus "create servers") |
| Windows templates, Tailscale, Windows updates, file uploads | `/pool/customers` | + guest agent commands² |
| Customer networks (`CUSTOMER_NETWORKS=true`) | `/sdn` (covers `/sdn/zones/<zone>`) | PanelNetwork: `SDN.Audit SDN.Allocate SDN.Use` |
| WireGuard VPN (`VPN_ENABLED=true`) | `/vms/<gateway VMID>` | PanelGateway: `VM.Audit` + guest agent commands² |
| Backups | `/pool/customers` | + `VM.Backup VM.Config.HWType VM.Config.CDROM` (and the `VM.Config.*` of "create servers") |
| | `/storage/<backup storage>` | PanelBackup: `Datastore.AllocateSpace Datastore.Audit` |
| Datacenter firewall read | `/` (not inherited) | PanelAudit: `Sys.Audit`, when needed for checks or enabled networking |

¹ `VM.GuestAgent.Audit` · ² `VM.GuestAgent.Unrestricted`.

## The basics

**Guest ownership requires Proxmox VE 9.2.33 or newer on every node.** The panel
checks each guest's Proxmox identity using `VM.Audit`; no extra write privilege is
needed for that check. Older versions do not provide a safe identity for both VMs
and containers, so assignments without it are unavailable to customers. Upgrade
all nodes before assigning servers. An older guest may need a configuration change
on an upgraded node before Proxmox gives it an identity.

After upgrading an existing panel, review each existing assignment in Proxmox and
explicitly assign it again in the Servers tab (or with `vm:assign`). The panel does
not automatically trust an old assignment based only on its server ID. Reassigning
a different guest clears the old server's panel setup state and expiry settings.

```bash
pveum user add panel@pve --comment "PVE Panel"

pveum role add PanelCustomer --privs "VM.Audit VM.PowerMgmt VM.Console VM.Snapshot VM.Snapshot.Rollback VM.GuestAgent.Audit"

pveum pool add customers
pveum acl modify /pool/customers --users panel@pve --roles PanelCustomer

# --privsep 0: the token has exactly the user's rights
pveum user token add panel@pve panel --privsep 0
```

Copy the token secret shown at the end (`PVE_TOKEN_ID=panel@pve!panel`,
`PVE_TOKEN_SECRET=…`). Then put each server you want to assign into the pool:

```bash
pveum pool modify customers --vms 101,102
```

This pool limits access only if no other direct or inherited ACL grants rights
outside it. Review the user's and token's effective permissions.

:::note Token with privilege separation
With `--privsep 0` as in the example, the token inherits the user's rights.
With `--privsep 1`, Proxmox computes the token's effective permissions as the
**intersection** of the user's and the token's ACLs. The token does not get
rights the user lacks, and it needs its own ACLs too: grant every role below to
the user (or a group) **and** to the token with `--tokens 'panel@pve!panel'`.
Check both with `pveum user permissions panel@pve` and
`pveum user token permissions panel@pve panel`.
See [Proxmox user management](https://pve.proxmox.com/wiki/User_Management#API_Tokens).
:::

## Customers create servers

Skip this if you only assign servers yourself.

During a clone Proxmox adds the guest to its pool only after the copy finishes.
To verify the guest while the creation task holds its lock, the panel therefore
needs read-only `VM.Audit` on `/vms`. This lets the token see metadata for all
guests, not just the customer pool. The panel still filters customer access by
assignment and guest identity. Do not enable self-service creation if you cannot
grant this read-only access.

```bash
# Clone and configure servers (CPU, memory, disk size, cloud-init, network)
pveum role add PanelGuestAudit --privs "VM.Audit"
pveum acl modify /vms --users panel@pve --roles PanelGuestAudit

pveum role modify PanelCustomer --append 1 \
  --privs "VM.Allocate VM.Clone VM.Config.CPU VM.Config.Memory VM.Config.Disk VM.Config.Cloudinit VM.Config.Options VM.Config.Network"

# The templates customers can choose from live in their own pool.
# Give them only read and clone rights, not the customer role.
pveum role add PanelTemplate --privs "VM.Audit VM.Clone"
pveum pool add templates
pveum pool modify templates --vms 9000,9001
pveum acl modify /pool/templates --users panel@pve --roles PanelTemplate

# The storage new disks are created on: datastore rights only
pveum role add PanelStorage --privs "Datastore.AllocateSpace Datastore.Audit"
pveum acl modify /storage/VMStorage --users panel@pve --roles PanelStorage
```

New servers are placed into the `customers` pool (`PVE_POOL`), so the panel's
normal rights cover them automatically.

**Container images (LXC):** customers can also create containers from downloaded
images ([Templates and container images](../guides/templates.md#container-images-lxc)).
The rights above cover them; additionally the panel reads the image file and creates
the container's disk:

```bash
# The storage the images are on (node → local → CT Templates)
pveum role add PanelImages --privs "Datastore.Audit"
pveum acl modify /storage/local --users panel@pve --roles PanelImages

# The storage container disks go to, if not already granted above
pveum acl modify /storage/local-lvm --users panel@pve --roles PanelStorage
```

## Guest agent commands: Windows, Tailscale, Windows updates, uploads

Needed when you offer **Windows templates** (password and computer name are set
through the guest agent), when **Tailscale** is on (`TAILSCALE_ENABLED=true`), for
**Windows updates** through the panel, or for [**file uploads**](../features/file-uploads.md)
(on by default; `UPLOAD_MAX_MB=0` switches them off):

```bash
# Proxmox VE 9
pveum role modify PanelCustomer --append 1 --privs "VM.GuestAgent.Unrestricted"
```

This lets the panel run commands and write files inside the customer servers through the
guest agent. Keep the API token secret.

## Customer networks (SDN)

With `CUSTOMER_NETWORKS=true` the panel creates the SDN zone, one VNet and subnet per
customer, and applies the SDN configuration:

```bash
pveum role add PanelNetwork --privs "SDN.Audit SDN.Allocate SDN.Use"
pveum acl modify /sdn --users panel@pve --roles PanelNetwork
```

The `/sdn` rule is inherited by the zone (`/sdn/zones/panel`, from `SDN_ZONE`)
and customer VNets. Depending on the Proxmox version and enabled features,
other read permissions may also be needed. The setup check lists:

| Setup check line | Needs | Used for |
|---|---|---|
| SDN (customer networks) — `/sdn` | `SDN.Audit SDN.Allocate` | read, create and apply networks |
| SDN zone panel — `/sdn/zones/panel` | `SDN.Use` | connect servers to their VNet |

Customer networks also need **host settings** — dnsmasq, a DHCP and a ping rule, and
the **datacenter firewall switched on** (without it, customers are not isolated). Follow
the steps in [Customer networks and isolation](../networking/customer-networks.md).

## WireGuard VPN gateway

With `VPN_ENABLED=true`, the panel configures WireGuard on the gateway VM through the
guest agent (replace `150` with its VMID, `VPN_GATEWAY_VMID`):

```bash
# Proxmox VE 9
pveum role add PanelGateway --privs "VM.Audit VM.GuestAgent.Unrestricted"
pveum acl modify /vms/150 --users panel@pve --roles PanelGateway
```

The gateway stays outside the customer pool, so customers can never see or control it.
Setting up the gateway itself: [WireGuard VPN](../networking/wireguard-vpn.md).

## Backups

Only if customers should make and restore backups (see [Backups](../features/backups.md)).
Replace `pbs` with the name of your backup storage:

```bash
pveum role modify PanelCustomer --append 1 --privs "VM.Backup VM.Config.HWType VM.Config.CDROM"

# Only if customers DON'T create servers (otherwise you already have these):
# a restore writes the backed-up configuration, and Proxmox checks these rights for it
pveum role modify PanelCustomer --append 1 \
  --privs "VM.Config.CPU VM.Config.Memory VM.Config.Disk VM.Config.Network VM.Config.Options VM.Config.Cloudinit"

pveum role add PanelBackup --privs "Datastore.AllocateSpace Datastore.Audit"
pveum acl modify /storage/pbs --users panel@pve --roles PanelBackup
```

A restore also creates the server's disks again, so the panel needs
`Datastore.AllocateSpace` on the storage the server's disks are on (the
`PanelStorage` role, already the case if customers create servers).

## Let the panel read the datacenter firewall

Customer isolation only works while the **datacenter firewall** is on. Reading that
setting needs `Sys.Audit` on `/`, so without it the setup check shows *Not checked*.
Networking features may also require it. This right is read-only, and with
`--propagate 0` it applies to `/` only, not to anything below it:

```bash
pveum role add PanelAudit --privs "Sys.Audit"
pveum acl modify / --users panel@pve --roles PanelAudit --propagate 0
```

## Check it

Open **Setup check** in the admin interface. Review its findings and suggested
commands; it cannot detect every missing or excessive permission. If Proxmox
rejects an action, check the privilege and path before granting it. Test all
enabled features with the dedicated account and review inherited ACLs.

To see what the panel's user and token have right now:

```bash
pveum user permissions panel@pve
pveum user token permissions panel@pve panel
```
