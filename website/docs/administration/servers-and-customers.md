---
title: Servers and customers
sidebar_position: 1
---

**Managing customer servers:** in the Servers tab, every server assigned to a
customer has buttons to start, shut down, restart, force stop and delete it.
Deleting stops the server if needed and removes it with its disks and snapshots
(type the server ID to confirm). Unassigned servers, templates and the VPN gateway
can't be controlled or deleted from the panel.

Before passing a server to another customer, stop it, remove the previous
customer's credentials and remote access, and place all of its network interfaces
on the intended network in Proxmox. The panel refuses an assignment while a
network interface is still on another customer's private network. Transferred
servers are treated as manually assigned, so the provider manages their isolation.

**Deleting a customer** removes everything that belongs to them, in the
background: their servers are stopped and deleted, their VPN devices removed from
the gateway, their private VNet and subnet deleted from Proxmox (SDN applied),
and finally the account. The dialog lists what will be deleted and asks for the
customer's email. Tick "Keep the servers you assigned" to only unassign servers
you gave them; servers they created are always deleted. The customer can't sign
in once deletion starts. If a step fails, the Customers tab shows the reason;
click Retry, which reopens the dialog with the current situation. Every step is
safe to repeat.

**Servers that are no longer the customer's but still in their network** (for
example a server you reassigned to yourself) keep the VNet in use, and Proxmox
can't remove a network that's in use. The dialog lists them and preselects **Keep
the private network**: the customer is deleted, the VNet stays for those servers,
and its address range isn't given to anyone else. Alternatively move the server
out first (Hardware, Network Device, another bridge). If you move it, also remove
the panel's firewall entries from it (Firewall: the `ipfilter-net0` IP set and
the rules starting with "panel:"), since they pin it to the customer's subnet. The CLI
commands still work if you prefer scripts:

```bash
npm run user:create -- admin@example.com 'a-long-password' --admin
npm run user:create -- customer@example.com 'another-long-password'
npm run vm:assign -- 101 customer@example.com "Web server"
```

`vm:assign` looks the guest up in the cluster, so it detects VM vs container
automatically.

After a panel upgrade, old assignments need a manual check and reassignment. First
confirm in Proxmox that the server really belongs to that customer, then assign it
again. Proxmox VE 9.2.33 or newer must provide the guest identity. If it is missing,
upgrade every node and make a configuration change on the guest on an upgraded node.
Do not reassign a server just because its numeric ID is the same.
