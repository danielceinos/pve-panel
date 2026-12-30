---
title: File uploads
sidebar_position: 2
---

Customers copy files into their servers by **dropping them on the server's page** — no
remote desktop, SFTP program or VPN needed. The files go through the QEMU guest agent, so
this works even for a server without a network connection.

![The Files tab: folder, drop area and the list of uploads](../../../docs/screenshots/file-uploads.png)

## For customers

Drop files anywhere on a server's page, or select **Choose files** on the **Files** tab.

| | |
|---|---|
| **Folder** | Suggested: the user's home folder (Linux) or *Downloads* (Windows). Any other existing folder can be entered with its full path, e.g. `/var/www/html` or `C:\inetpub\wwwroot` |
| **Size** | Up to 1 GB per file, unless the administrator sets another limit |
| **Names that already exist** | The panel asks once for everything dropped together: **Replace** or **Skip** |
| **Progress** | Four files at a time, each with its own progress and **Cancel**; the others wait in the list |
| **Problems** | The list says what went wrong, and offers **Try again** where that can help |

The rest of the panel can be used meanwhile, but the browser tab has to stay open: signing
out or closing it cancels the files that aren't finished (customers are asked first). After
a lost connection, uploads go on by themselves if it is back within two minutes.

**Not possible:** whole folders (pack them into a .zip file first) and uploads to
containers, which have no guest agent.

## What a server needs

- It is **running**, and the **QEMU guest agent** is installed, started and switched on in
  Proxmox (*Options → QEMU Guest Agent*).
- **Free disk space** for the files, plus up to 64 MB while they are uploaded.
- **Linux:** the programs `base64`, `df`, `flock`, `gzip`, `stat` and `truncate`. The common
  distributions include them, Alpine Linux too.
- **Windows:** Windows 10, Windows Server 2016 or newer (Windows PowerShell 5.1).

If something is missing, the Files tab says what. It is ready as soon as that is fixed.

### Red Hat, AlmaLinux, Rocky Linux and CentOS Stream

These systems keep the guest agent from running commands and writing files. Allow it once in
each server, or in the template, as `root`:

```bash
# The agent's own list of commands. Which of the two lines applies depends on the
# version; the other one changes nothing.
sed -i 's/^FILTER_RPC_ARGS="--allow-rpcs=/&guest-exec,guest-exec-status,guest-file-open,guest-file-write,guest-file-close,/' /etc/sysconfig/qemu-ga
sed -i -E 's/^(BLACKLIST_RPC|BLOCK_RPCS)=.*/\1=/' /etc/sysconfig/qemu-ga

# SELinux, only for the guest agent
dnf install -y policycoreutils-python-utils
semanage permissive -a virt_qemu_ga_t

systemctl restart qemu-guest-agent
```

After that, the guest agent may do as much as it does on Debian or Ubuntu. On Fedora, only
the SELinux part is needed.

## How it works

1. The browser sends each file to the panel in blocks of 880 KB.
2. The panel compresses a block and has the guest agent write it, in pieces of up to 42 KB,
   to a temporary folder in the server that only its administrator can open.
3. The server joins the pieces in a hidden file (`.pve-panel-upload-…`) in the target folder.
   A checksum finds anything damaged on the way.
4. Only the complete file gets its real name, so programs in the server never see half a file.

The panel stores nothing on its own disk and holds at most 8 blocks per customer in memory.
Whatever isn't finished is removed from the server: when the upload is cancelled, or after
15 minutes without progress. If the panel or the server was restarted in between, the next
upload to this server after two days cleans up.

On Linux, new files belong to the owner of the folder they are in, and replaced files keep
their owner and permissions. On Windows, new files get the permissions of the folder, and
replaced files keep theirs.

## For administrators

- **Right in Proxmox:** uploads need `VM.GuestAgent.Unrestricted` on the customer pool — see
  [Prepare Proxmox VE](../installation/proxmox.md#guest-agent-commands-windows-tailscale-windows-updates-uploads).
  Without it, customers are told to ask you, and the
  [Setup check](../administration/setup-check.md) warns and shows the command.
- **Network isolation:** as for the console, the panel first checks the isolation of the
  server's network. Servers you assigned by hand need `TRUST_ASSIGNED_NETWORKS=true` — see
  [Customer networks](../networking/customer-networks.md). Until then, customers are told to
  ask you, and the Setup check lists these servers.
- **Largest file:** `UPLOAD_MAX_MB` in `.env` (default 1024). `0` switches uploads off for
  everyone: no Files tab, and no warning in the setup check.
- **Activity log:** every uploaded file is recorded with the customer, the server and its
  full path.
- **Reverse proxy:** nothing to change. Each request is smaller than 1 MB, the default limit
  of nginx.

:::warning Uploads have administrator rights in the server
The guest agent writes as `root` (Linux) or `SYSTEM` (Windows), into any folder the customer
enters. Whoever can upload files to a server can take it over completely. That is fine for
servers customers manage themselves. If you assign servers in which customers must *not* be
administrators, switch uploads off.
:::

## Good to know

- **Try it on a test server first.** The panel's side is covered by automated tests against a
  simulated Proxmox: the Linux commands really run there, the ones for Windows are imitated.
- Files travel as many small pieces through the Proxmox API. For files of several GB, SFTP or
  a network share stays the better way.
- A program that has the old file open can block replacing it on Windows. Close the program and
  select **Try again**: the file isn't sent a second time.
- While a backup or snapshot freezes the server's disks, uploads wait for it.
