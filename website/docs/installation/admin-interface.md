---
title: Reaching the admin interface
sidebar_position: 6
---

By default the admin server listens on `127.0.0.1:3001` only. From your own
machine, open an SSH tunnel and browse to http://localhost:3001:

```bash
ssh -L 3001:127.0.0.1:3001 you@panel-host
```

To reach it over a private administrator VPN instead, bind to the appropriate
interface and restrict access with a firewall. Exclude customer networks and
customer VPN clients; a private address alone is not sufficient protection.

In Docker, the admin server listens on all container interfaces. Publishing the
host port on loopback does not stop peers on the Docker network from connecting
to it directly. Keep that network dedicated to trusted services and do not attach
customer workloads or untrusted containers. Never route the admin portal through
the customer-facing proxy. See the [production checklist](../security/production-hardening.md).
