---
title: MCP access
sidebar_position: 7
---

Customers connect AI assistants to the panel with the **Model Context Protocol** (MCP).
Each user creates personal tokens under **Account → MCP access**, and every tool call acts
as that user: the same ownership checks, plan limits, rate limits and audit log as the
browser apply.

## Create a token

1. Open **Account** (the email address at the bottom of the sidebar) and find **MCP access**.
2. Select **Create token**, give it a name (for example, "Claude Desktop") and copy the
   token. It is shown only once.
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

If you signed in more than 15 minutes ago, the panel asks for your password before
creating a token.

## Available tools

| Area | Tools |
|---|---|
| Servers | `list_servers`, `get_server`, `create_server`, `delete_server`, `resize_server`, `reinstall_server`, `extend_server`, `power_server` |
| Snapshots | `list_snapshots`, `create_snapshot`, `rollback_snapshot`, `delete_snapshot` |
| Backups | `list_backups`, `create_backup`, `restore_backup`, `delete_backup` |
| Account and tasks | `get_account`, `list_templates`, `get_task` |

Tools follow the same rules as the panel. For example, servers set up by the provider cannot
be deleted or reinstalled, servers owned by someone else return *Server not found*, and
backups or self-service creation must be enabled for the account.

Actions that run in the background return a Proxmox task ID (`UPID:...`) or backup job.
Use `get_task` to wait for a task and `list_backups` to follow a backup or restore job.

## Revoke a token

Tokens are listed with their name, prefix, creation date and last use. Remove one with
**Remove**; anything using it stops working at once. Deleting the customer account removes
its tokens as well.

## How it's secured

- Tokens are random 256-bit values (`pvep_...`). Only their **SHA-256 hash** is stored in
  the database; the full token is shown once.
- Each user may have up to 20 tokens.
- Creating a token needs a live customer session and a recent sign-in or the password.
- Every MCP request is authenticated with `Authorization: Bearer <token>`. A token is
  bound to its owner and is rejected after revocation or when the account is being deleted.
- Tools call the panel's own customer API as the token owner. They cannot use the admin
  portal or administer other customers.
- MCP calls are rate limited and appear in the admin **Activity** log. Use HTTPS and treat
  tokens like passwords.
