---
title: Backups
sidebar_position: 6
---

Customers back up their servers, restore them, and — with a **Proxmox Backup Server**
(PBS) — browse a backup and download single files, all from the **Backups** tab of the
server page.

![Backups tab](../../../docs/screenshots/backups.png)

## What customers can do

| Action | What happens |
|---|---|
| **Back up now** | A full backup of the server while it keeps running (snapshot mode). Runs in the background; the tab shows the progress. |
| **Automatic backups** | Every day or every week at a time of their choice (in their own time zone). They choose how many automatic backups to keep; older ones are deleted. Backups they make themselves are never deleted automatically. |
| **Browse files** | Opens a backup like a folder: download a single file, or a whole folder as `.zip`. The server isn't touched. *Needs a Proxmox Backup Server.* |
| **Restore** | Replaces the whole server with the backup. By default the current state is backed up first, so a restore can be undone. The server is stopped for the restore and started again afterwards if it was running. |
| **Delete** | Removes a backup they made. |

![Browsing the files in a backup](../../../docs/screenshots/backup-files.png)

## Setting it up

### 1. A backup storage

Any Proxmox storage with the content **"VZDump backup file"** works. A **Proxmox Backup
Server** is recommended: it deduplicates (daily backups cost little space), verifies
backups, and is required for browsing files.

Add the PBS as a storage in Proxmox (Datacenter → Storage → Add → Proxmox Backup Server)
on all nodes that run customer servers. The panel uses this storage through the
Proxmox API; it never needs the backup server's credentials.

### 2. Rights for the panel

```bash
# Back up and restore the servers in the pool
pveum role modify PanelCustomer --append 1 --privs "VM.Backup"

# Restoring writes the backed-up configuration: Proxmox checks these rights for it
pveum role modify PanelCustomer --append 1 \
  --privs "VM.Config.CPU VM.Config.Memory VM.Config.Disk VM.Config.Network VM.Config.Options VM.Config.HWType VM.Config.CDROM VM.Config.Cloudinit"

# The backup storage (here called "pbs")
pveum role add PanelBackup --privs "Datastore.AllocateSpace Datastore.Audit"
pveum acl modify /storage/pbs --users panel@pve --roles PanelBackup
```

A restore also creates the server's disks again, so the panel needs
`Datastore.AllocateSpace` on the storage the server's disks are on. If customers create
servers, that's already the case.

The [Setup check](../administration/setup-check.md) shows which of these rights are missing.

### 3. Switch it on

**Settings → Backups** in the admin interface:

| Setting | Meaning |
|---|---|
| Allow customers to make and restore backups | On/off for everyone |
| Backup storage | The storage from step 1 |
| Backups per server | How many backups a customer may keep per server (made by them or automatic). Per customer under **Customers → Limits** (0 = no backups for that customer). |
| Automatic backups | Customers may set up daily/weekly backups |
| Keep backups of deleted servers | On by default. If disabled, the panel removes only verified, unprotected backups of the deleted assignment. |

## Privacy: who sees which backup

- A customer sees only panel backups verified for their current server assignment.
  Reassigning a server, even back to the same customer, starts a new assignment.
- Backups from Proxmox jobs and other external tools stay provider-only. They no
  longer appear in the customer portal, regardless of their creation time.
- Older panel backup records lack verifiable volume provenance. They also stay
  provider-only after the upgrade; they are not automatically linked by time or
  owner. The panel does not delete or alter those backups. Review them in Proxmox.
- New panel backups require a task log that names one archive and a matching
  unique marker in the backup's first notes line. Missing notes, an unavailable
  log, or ambiguous results cause the job to fail closed. The backup may still
  exist in Proxmox and must be reviewed there. Interrupted older jobs without
  the marker cannot be attributed safely.
- Do not copy or edit panel backup notes, replace a backup at the same volume ID,
  or repoint a storage ID. The panel checks the marker, volume ID and storage
  metadata, but cannot distinguish a perfect copy controlled by an administrator.
  Restrict write access to backup storage and the Proxmox task logs to trusted
  operators. If a volume is replaced, remove its old panel record only after
  reviewing it; never copy attribution to another volume.
- Automatic rotation deletes only verified backups of the current assignment.
  When server deletion also removes backups, copies of other assignments and copies
  that cannot be verified stay available to the administrator in Proxmox.
- Every file download is recorded in the **Activity** log.

## Good to know

- Backups don't count against the customer's disk quota. A restore does check the plan:
  a backup of a larger server can't be restored if it doesn't fit.
- Restoring replaces the server including its snapshots. For a server on a
  panel-managed network, the panel checks the backup's saved network before
  restoring it. The restored server stays stopped if the panel cannot verify
  the network or restore its firewall rules.
- At most two backups run at the same time (`BACKUP_PARALLEL` in `.env`); others wait.
  Jobs survive a restart of the panel. A job is checked against the current owner,
  server state and backup access before it runs. Older jobs that lack these details
  cannot safely resume. Older automatic schedules must be set up again.
- The panel blocks changes to a server while its backup or restore is running.
  If the panel cannot tell whether a Proxmox task finished, it keeps the server
  blocked for an administrator to check. A restart retries known task IDs.
  Proxmox and the panel database do not share a transaction: changes made directly
  in Proxmox, or by another service, are outside this protection.
- The first **Browse files** on a backup takes up to a minute: Proxmox starts a small
  helper VM to read it.
- Whole-server restore is supported for VMs and containers (LXC).
