---
title: MCP access
sidebar_position: 7
---

Customers connect AI assistants to the panel with the **Model Context Protocol** (MCP).
Each user creates personal tokens under **Account → MCP access**, and every tool call acts
as that user: the same ownership checks, plan limits, rate limits and audit log as the
browser apply. MCP is **off by default**. The operator must set `MCP_ENABLED=true`
and restart the panel. When off, `/mcp` and customer token endpoints return 404.
Existing tokens remain stored until revoked or expired; turning MCP on again reactivates
any that are still valid.

## Create a token

1. Open **Account** (the email address at the bottom of the sidebar) and find **MCP access**.
2. Give the token a name and choose its lifetime. Tokens are read-only by default.
   Select **Allow changes and deletion** only if the assistant needs write access.
   Enter your panel password and select **Create token**. Copy it now; it is shown only once.
3. Add the token to your MCP client together with the customer portal address:

   - **Server URL:** `https://panel.example.com/mcp`
   - **Transport:** Streamable HTTP (`POST`)
   - **Header:** `Authorization: Bearer pvep_...`

Some clients accept a JSON configuration like this (check your client's own syntax):

```json
{
  "mcpServers": {
    "pve-panel": {
      "type": "http",
      "url": "https://panel.example.com/mcp",
      "headers": {
        "Authorization": "Bearer pvep_your_token_here"
      }
    }
  }
}
```

The endpoint is stateless: each request is authenticated on its own, with no session to
keep. It answers JSON-RPC requests with JSON. `GET` and `DELETE /mcp` return `405`.

Creating a token always requires the account's panel password, even after a recent
sign-in. An account without a usable panel password (for example an SSO-only account)
cannot create a token. Tokens expire after at most `MCP_TOKEN_TTL_DAYS` days (default
30; allowed range 1–90). The form can choose a shorter lifetime. Updating the setting
affects new tokens; existing tokens keep their expiry. Requests can contain at most
20 JSON-RPC messages.

## Available tools

| Area | Tools |
|---|---|
| Servers | `list_servers`, `get_server`, `create_server`, `delete_server`, `resize_server`, `reinstall_server`, `extend_server`, `power_server` |
| Snapshots | `list_snapshots`, `create_snapshot`, `rollback_snapshot`, `delete_snapshot` |
| Backups | `list_backups`, `create_backup`, `restore_backup`, `delete_backup` |
| Account and tasks | `get_account`, `list_templates`, `get_task` |

Read-only tokens list and can call only the read-only tools. Write tokens can call all
the tools below. Tools follow the same rules as the panel. For example, servers set up by the provider cannot
be deleted or reinstalled, servers owned by someone else return *Server not found*, and
backups or self-service creation must be enabled for the account.

Actions that run in the background return a Proxmox task ID (`UPID:...`) or backup job.
Use `get_task` to wait for a task and `list_backups` to follow a backup or restore job.

## Revoke a token

Tokens are listed with their name, prefix, access, expiry and last use. Remove one with
**Remove**. An administrator can list and remove a customer's tokens from the customer
list on the admin portal, even if MCP is disabled. Revocation stops subsequent requests
and remaining messages in a batch; work already started may continue. Password resets,
setting a password through an invitation, account deletion, and security resets also
revoke tokens. Sign-in policy changes that require 2FA and changes to admin rights revoke
tokens too.

On upgrade, tokens created before expiry and scopes were added are revoked. Create new
tokens and update your clients.

## How it's secured

- Tokens are random 256-bit values (`pvep_...`). Only their **SHA-256 hash** is stored in
  the database; the full token is shown once.
- Each user may have up to 20 tokens.
- Creating a token needs a live customer session and fresh confirmation of the panel password.
- Every MCP request is authenticated with `Authorization: Bearer <token>`. A token is
  bound to its owner and is rejected after revocation or when the account is being deleted.
- Tools call the panel's own customer API as the token owner. They cannot use the admin
  portal or administer other customers.
- MCP calls, including denied and failed tool calls, are attributed to a token in the admin **Activity** log.
  Calls are rate limited. Use HTTPS and treat tokens like passwords.
