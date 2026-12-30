// MCP (Model Context Protocol) server for the customer panel.
//
// Transport: Streamable HTTP at POST /mcp (JSON-RPC 2.0, JSON responses).
// Auth:      Authorization: Bearer <personal token created in Account>.
// A token acts as its user: every tool calls the normal panel API with a
// short-lived session for that user, so ownership checks, schemas, plan limits,
// audit logging and rate limits are the same as in the browser.

import bcrypt from 'bcryptjs';
import { db, audit } from '../db.js';
import { config } from '../config.js';
import { versionInfo } from '../version.js';
import {
  authenticateToken, createToken, listTokens, revokeToken, tokenRevocationGeneration,
} from '../mcpTokens.js';
import { sessionIsValid } from '../sessions.js';

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const LATEST_PROTOCOL = PROTOCOL_VERSIONS[0];

// This allowlist is the authorization policy, not the client-facing hints.
// New tools are write-scoped until explicitly reviewed and added here.
const READ_TOOLS = new Set(['list_servers', 'get_server', 'get_account', 'list_templates',
  'list_snapshots', 'list_backups', 'get_task']);

const VMID = { type: 'integer', minimum: 100, description: 'Server ID (VMID)' };
const SNAPSHOT_NAME = { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_-]{1,39}$' };
const VOLID = { type: 'string', minLength: 3, maxLength: 300, pattern: '^[A-Za-z0-9][A-Za-z0-9_.-]*:[A-Za-z0-9_./:+-]+$' };
const TEMPLATE_ID = {
  anyOf: [
    { type: 'integer', minimum: 100 },
    { type: 'string', pattern: '^ct-[0-9]{1,9}$' },
  ],
  description: 'Template VMID, or "ct-<id>" for a container image',
};

function toolArguments(args) {
  if (args === undefined) return {};
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Arguments must be an object');
  return args;
}

function vmidOf(args) {
  const vmid = args.vmid;
  if (!Number.isInteger(vmid) || vmid < 100) throw new Error('vmid must be a server ID (100 or higher)');
  return vmid;
}

function pathVmid(args) {
  return `/api/vms/${vmidOf(args)}`;
}

function withDefined(obj, keys) {
  const out = {};
  for (const key of keys) if (obj[key] !== undefined) out[key] = obj[key];
  return out;
}

/** Calls the panel's own customer API as the token's user. */
async function panelApi(req, app, method, url, payload) {
  const internal = app.createInternalSession(req.account.id, { method, url });
  try {
    const res = await app.inject({
      method,
      url,
      payload,
      headers: { authorization: `Bearer ${internal.token}` },
      remoteAddress: req.ip,
    });
    let data = null;
    if (res.body) {
      try { data = JSON.parse(res.body); } catch { data = res.body; }
    }
    if (res.statusCode >= 400) {
      const message = data?.error || (typeof data === 'string' && data) || `Request failed (${res.statusCode})`;
      throw new Error(message);
    }
    return data;
  } finally {
    internal.end();
  }
}

const TOOLS = [
  {
    name: 'list_servers',
    description: 'List the servers owned by the signed-in user with live status, resources, expiry and setup state.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    run: ({ req, app }) => panelApi(req, app, 'GET', '/api/vms'),
  },
  {
    name: 'get_server',
    description: 'Get details of one owned server: state, power status, specs, IP addresses, usage and available actions.',
    inputSchema: {
      type: 'object',
      properties: { vmid: VMID },
      required: ['vmid'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    run: ({ req, app }, args) => panelApi(req, app, 'GET', pathVmid(args)),
  },
  {
    name: 'get_account',
    description: 'Get the signed-in account: self-service limits and usage, private network, VPN, Tailscale and backup availability.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    run: ({ req, app }) => panelApi(req, app, 'GET', '/api/account'),
  },
  {
    name: 'list_templates',
    description: 'List the templates the signed-in user may create servers from. Needs self-service creation enabled for the account.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    run: ({ req, app }) => panelApi(req, app, 'GET', '/api/templates'),
  },
  {
    name: 'create_server',
    description: 'Create a new server from a template within the account plan. Runs in the background; returns the new server ID.',
    inputSchema: {
      type: 'object',
      properties: {
        hostname: { type: 'string', pattern: '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$', description: 'Lowercase hostname' },
        templateId: TEMPLATE_ID,
        cores: { type: 'integer', minimum: 1, maximum: 128 },
        memoryMb: { type: 'integer', minimum: 512, maximum: 1048576 },
        diskGb: { type: 'integer', minimum: 1, maximum: 65536 },
        username: { type: 'string', pattern: '^[a-z_][a-z0-9_-]{0,31}$' },
        password: { type: 'string', minLength: 12, maxLength: 200 },
        sshKeys: { type: 'string', maxLength: 16000 },
      },
      required: ['hostname', 'templateId', 'cores', 'memoryMb', 'diskGb'],
      additionalProperties: false,
    },
    run: ({ req, app }, args) => panelApi(req, app, 'POST', '/api/vms',
      withDefined(args, ['hostname', 'templateId', 'cores', 'memoryMb', 'diskGb', 'username', 'password', 'sshKeys'])),
  },
  {
    name: 'delete_server',
    description: 'Delete a server created by the customer. This destroys the server and its disks; it cannot be undone.',
    inputSchema: {
      type: 'object',
      properties: { vmid: VMID },
      required: ['vmid'],
      additionalProperties: false,
    },
    annotations: { destructiveHint: true },
    run: ({ req, app }, args) => panelApi(req, app, 'DELETE', pathVmid(args)),
  },
  {
    name: 'resize_server',
    description: 'Change CPU cores, memory or disk of a customer-created server within its plan. Disks can only grow.',
    inputSchema: {
      type: 'object',
      properties: {
        vmid: VMID,
        cores: { type: 'integer', minimum: 1, maximum: 128 },
        memoryMb: { type: 'integer', minimum: 512, maximum: 1048576 },
        diskGb: { type: 'integer', minimum: 1, maximum: 65536 },
        restart: { type: 'boolean', description: 'Restart the server afterwards if needed' },
      },
      required: ['vmid'],
      additionalProperties: false,
    },
    run: ({ req, app }, args) => panelApi(req, app, 'POST', `${pathVmid(args)}/resize`,
      withDefined(args, ['cores', 'memoryMb', 'diskGb', 'restart'])),
  },
  {
    name: 'reinstall_server',
    description: 'Reinstall a customer-created server from a template. Everything on the server and its snapshots are erased.',
    inputSchema: {
      type: 'object',
      properties: {
        vmid: VMID,
        templateId: TEMPLATE_ID,
        username: { type: 'string', pattern: '^[a-z_][a-z0-9_-]{0,31}$' },
        password: { type: 'string', minLength: 12, maxLength: 200 },
        sshKeys: { type: 'string', maxLength: 16000 },
      },
      required: ['vmid', 'templateId'],
      additionalProperties: false,
    },
    annotations: { destructiveHint: true },
    run: ({ req, app }, args) => panelApi(req, app, 'POST', `${pathVmid(args)}/reinstall`,
      withDefined(args, ['templateId', 'username', 'password', 'sshKeys'])),
  },
  {
    name: 'extend_server',
    description: 'Extend the expiry date of a server when the provider allows customers to extend it themselves.',
    inputSchema: {
      type: 'object',
      properties: { vmid: VMID },
      required: ['vmid'],
      additionalProperties: false,
    },
    run: ({ req, app }, args) => panelApi(req, app, 'POST', `${pathVmid(args)}/extend`),
  },
  {
    name: 'power_server',
    description: 'Start, shut down, reboot or force-stop a server.',
    inputSchema: {
      type: 'object',
      properties: {
        vmid: VMID,
        action: { type: 'string', enum: ['start', 'shutdown', 'reboot', 'stop'] },
      },
      required: ['vmid', 'action'],
      additionalProperties: false,
    },
    run: ({ req, app }, args) => {
      const action = String(args.action ?? '');
      if (!['start', 'shutdown', 'reboot', 'stop'].includes(action)) {
        throw new Error('action must be start, shutdown, reboot or stop');
      }
      return panelApi(req, app, 'POST', `${pathVmid(args)}/power/${action}`);
    },
  },
  {
    name: 'list_snapshots',
    description: 'List snapshots of an owned server.',
    inputSchema: {
      type: 'object',
      properties: { vmid: VMID },
      required: ['vmid'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    run: ({ req, app }, args) => panelApi(req, app, 'GET', `${pathVmid(args)}/snapshots`),
  },
  {
    name: 'create_snapshot',
    description: 'Create a snapshot of an owned server. For QEMU VMs that are running, RAM can be included.',
    inputSchema: {
      type: 'object',
      properties: {
        vmid: VMID,
        name: { ...SNAPSHOT_NAME, description: 'Snapshot name (letters, numbers, - and _, starts with a letter)' },
        description: { type: 'string', maxLength: 200 },
        includeRam: { type: 'boolean' },
      },
      required: ['vmid', 'name'],
      additionalProperties: false,
    },
    run: ({ req, app }, args) => panelApi(req, app, 'POST', `${pathVmid(args)}/snapshots`,
      withDefined(args, ['name', 'description', 'includeRam'])),
  },
  {
    name: 'rollback_snapshot',
    description: 'Roll an owned server back to a snapshot. Changes made after the snapshot are lost.',
    inputSchema: {
      type: 'object',
      properties: {
        vmid: VMID,
        name: { ...SNAPSHOT_NAME, description: 'Snapshot name' },
      },
      required: ['vmid', 'name'],
      additionalProperties: false,
    },
    annotations: { destructiveHint: true },
    run: ({ req, app }, args) => panelApi(req, app, 'POST',
      `${pathVmid(args)}/snapshots/${encodeURIComponent(String(args.name ?? ''))}/rollback`),
  },
  {
    name: 'delete_snapshot',
    description: 'Delete a snapshot of an owned server.',
    inputSchema: {
      type: 'object',
      properties: {
        vmid: VMID,
        name: { ...SNAPSHOT_NAME, description: 'Snapshot name' },
      },
      required: ['vmid', 'name'],
      additionalProperties: false,
    },
    annotations: { destructiveHint: true },
    run: ({ req, app }, args) => panelApi(req, app, 'DELETE',
      `${pathVmid(args)}/snapshots/${encodeURIComponent(String(args.name ?? ''))}`),
  },
  {
    name: 'list_backups',
    description: 'Get the backups of an owned server, its current backup job and automatic backup schedule.',
    inputSchema: {
      type: 'object',
      properties: { vmid: VMID },
      required: ['vmid'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    run: ({ req, app }, args) => panelApi(req, app, 'GET', `${pathVmid(args)}/backups`),
  },
  {
    name: 'create_backup',
    description: 'Start a backup of an owned server now. Runs in the background; returns the backup job.',
    inputSchema: {
      type: 'object',
      properties: { vmid: VMID },
      required: ['vmid'],
      additionalProperties: false,
    },
    run: ({ req, app }, args) => panelApi(req, app, 'POST', `${pathVmid(args)}/backups`),
  },
  {
    name: 'restore_backup',
    description: 'Restore an owned server from one of its backups. Optionally back up the current state first and start the server afterwards.',
    inputSchema: {
      type: 'object',
      properties: {
        vmid: VMID,
        id: { ...VOLID, description: 'Backup ID (volume ID from list_backups)' },
        backupFirst: { type: 'boolean', description: 'Back up the current state before restoring' },
        start: { type: 'boolean', description: 'Start the server after restoring' },
      },
      required: ['vmid', 'id'],
      additionalProperties: false,
    },
    annotations: { destructiveHint: true },
    run: ({ req, app }, args) => panelApi(req, app, 'POST', `${pathVmid(args)}/backups/restore`,
      { id: args.id, ...withDefined(args, ['backupFirst', 'start']) }),
  },
  {
    name: 'delete_backup',
    description: 'Delete a backup made through the panel for an owned server.',
    inputSchema: {
      type: 'object',
      properties: {
        vmid: VMID,
        id: { ...VOLID, description: 'Backup ID (volume ID from list_backups)' },
      },
      required: ['vmid', 'id'],
      additionalProperties: false,
    },
    annotations: { destructiveHint: true },
    run: ({ req, app }, args) => panelApi(req, app, 'DELETE',
      `${pathVmid(args)}/backups?id=${encodeURIComponent(String(args.id ?? ''))}`),
  },
  {
    name: 'get_task',
    description: 'Check progress of a Proxmox task started through the panel (for example a power action or snapshot).',
    inputSchema: {
      type: 'object',
      properties: { upid: { type: 'string', minLength: 1, description: 'Task ID returned by another tool' } },
      required: ['upid'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    run: ({ req, app }, args) => {
      const upid = String(args.upid ?? '');
      if (!upid) throw new Error('upid is required');
      return panelApi(req, app, 'GET', `/api/tasks/${encodeURIComponent(upid)}`);
    },
  },
].map((tool) => ({
  ...tool,
  scope: READ_TOOLS.has(tool.name) ? 'read' : 'write',
  public: {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    ...(tool.annotations ? { annotations: tool.annotations } : {}),
  },
}));

const toolByName = new Map(TOOLS.map((t) => [t.name, t]));

function canUseTool(token, tool) {
  return tool.scope !== 'write' || token?.scope === 'write';
}

function tokenAudit(req) {
  const token = req.mcpToken;
  return token ? { tokenId: token.id, tokenName: token.name, tokenPrefix: token.prefix, tokenScope: token.scope } : {};
}

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

async function handleMessage(message, ctx) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return rpcError(null, -32600, 'Invalid Request');
  }
  const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
  const id = message.id;
  if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return hasId ? rpcError(id, -32600, 'Invalid Request') : null;
  }

  // Notifications have no response (HTTP 202 with an empty body).
  if (!hasId) {
    if (message.method === 'notifications/initialized' || message.method === 'notifications/cancelled') return null;
    return null;
  }

  switch (message.method) {
    case 'initialize': {
      const requested = message.params?.protocolVersion;
      const protocolVersion = PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL;
      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'pve-panel', version: versionInfo.version },
        instructions: 'Tools act as the signed-in panel user. Server access follows the same ownership rules and plan '
          + 'limits as the panel. Actions that run in the background return a task or job ID.',
      });
    }
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, {
        tools: TOOLS.filter((t) => canUseTool(ctx.req.mcpToken, t)).map((t) => t.public),
      });
    case 'tools/call': {
      const name = message.params?.name;
      const tool = typeof name === 'string' ? toolByName.get(name) : null;
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${name ?? ''}`);
      if (!canUseTool(ctx.req.mcpToken, tool)) {
        audit(ctx.req, Number.isInteger(message.params?.arguments?.vmid) ? message.params.arguments.vmid : null,
          'mcp_tool_denied', { tool: tool.name, ...tokenAudit(ctx.req) });
        return rpcResult(id, {
          content: [{ type: 'text', text: `This token is read-only; ${tool.name} needs a write token.` }],
          isError: true,
        });
      }
      try {
        const args = toolArguments(message.params?.arguments);
        const result = await tool.run(ctx, args);
        let auditVmid = null;
        if (Number.isInteger(args?.vmid)) auditVmid = args.vmid;
        else if (Number.isInteger(result?.vmid)) auditVmid = result.vmid;
        audit(ctx.req, auditVmid, 'mcp_tool_call', { tool: tool.name, ...tokenAudit(ctx.req) });
        return rpcResult(id, {
          content: [{ type: 'text', text: JSON.stringify(result ?? null, null, 2) }],
        });
      } catch (err) {
        audit(ctx.req, Number.isInteger(message.params?.arguments?.vmid) ? message.params.arguments.vmid : null,
          'mcp_tool_failed', { tool: tool.name, ...tokenAudit(ctx.req) });
        return rpcResult(id, {
          content: [{ type: 'text', text: err?.message ?? String(err) }],
          isError: true,
        });
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${message.method}`);
  }
}

export default async function mcpRoutes(app) {
  if (!config.mcp.enabled) {
    const disabled = async (req, reply) => reply
      .header('Cache-Control', 'no-store')
      .code(404)
      .send({ error: 'MCP access is disabled' });
    app.get('/api/account/mcp-tokens', disabled);
    app.post('/api/account/mcp-tokens', disabled);
    app.delete('/api/account/mcp-tokens/:id', disabled);
    app.get('/mcp', disabled);
    app.post('/mcp', disabled);
    app.delete('/mcp', disabled);
    return;
  }

  // ---- Tokens managed from the account page (session auth) ---------------------

  app.get('/api/account/mcp-tokens', { preHandler: app.authenticate }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return { tokens: listTokens(req.account.id), maxDays: config.mcp.tokenTtlDays };
  });

  app.post('/api/account/mcp-tokens', {
    preHandler: app.authenticate,
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: {
      body: {
        type: 'object',
        required: ['name'],
        additionalProperties: false,
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 60 },
          password: { type: 'string', maxLength: 200 },
          scope: { type: 'string', enum: ['read', 'write'] },
          expiresInDays: { type: 'integer', minimum: 1, maximum: config.mcp.tokenTtlDays },
        },
      },
    },
  }, async (req, reply) => {
    // Token creation always needs the password: a recent session cookie alone
    // is not a fresh authentication factor.
    const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.account.id);
    const generation = tokenRevocationGeneration(req.account.id);
    const ok = req.body.password && row
      && await bcrypt.compare(req.body.password, row.password_hash);
    if (!ok) {
      return reply.code(403).send({
        error: req.body.password ? 'The password is not correct' : 'Confirm with your password to create a token',
        needPassword: true,
      });
    }
    // A reset may complete while bcrypt is running. Do not mint a token from
    // an account state that changed during confirmation.
    if (!sessionIsValid(req.sessionId, req.account.id, 'customer', req.user.sv)
      || generation !== tokenRevocationGeneration(req.account.id)) {
      return reply.code(403).send({ error: 'Account security changed. Sign in again.' });
    }
    const created = createToken(req.account.id, req.body.name, {
      scope: req.body.scope ?? 'read',
      expiresInDays: req.body.expiresInDays,
      securityVersion: req.user.sv,
      sessionId: req.sessionId,
    });
    audit(req, null, 'mcp_token_created', {
      tokenId: created.id, name: created.name, prefix: created.prefix, scope: created.scope, expiresAt: created.expiresAt,
    });
    return reply.header('Cache-Control', 'no-store').code(201).send(created);
  });

  app.delete('/api/account/mcp-tokens/:id', { preHandler: app.authenticate }, async (req, reply) => {
    const id = Number(req.params.id);
    const removed = Number.isInteger(id) ? revokeToken(req.account.id, id) : null;
    if (!removed) return reply.code(404).send({ error: 'Token not found' });
    audit(req, null, 'mcp_token_revoked', {
      tokenId: removed.id, name: removed.name, prefix: removed.prefix, scope: removed.scope,
    });
    return reply.code(204).send();
  });

  // ---- MCP endpoint (personal token auth) --------------------------------------

  app.get('/mcp', async (req, reply) => reply.code(405).header('Allow', 'POST')
    .send({ error: 'This MCP server only accepts POST requests' }));
  app.delete('/mcp', async (req, reply) => reply.code(405).header('Allow', 'POST')
    .send({ error: 'This MCP server only accepts POST requests' }));

  app.post('/mcp', {
    config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const auth = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1]?.trim();
    const resolved = authenticateToken(auth);
    if (!resolved) {
      return reply.code(401).header('WWW-Authenticate', 'Bearer').send({ error: 'Unauthorized' });
    }
    req.account = resolved.account;
    req.mcpToken = resolved.token;

    const body = req.body;
    if (Array.isArray(body)) {
      if (!body.length) return reply.code(400).send(rpcError(null, -32600, 'Invalid Request'));
      if (body.length > config.mcp.maxBatch) {
        return reply.code(400).send(rpcError(null, -32600, `Batch too large (max ${config.mcp.maxBatch} messages)`));
      }
      const responses = [];
      for (const message of body) {
        // A previous message can await I/O while another request revokes the token.
        const current = authenticateToken(auth);
        if (!current || current.token.id !== resolved.token.id) {
          return reply.code(401).header('WWW-Authenticate', 'Bearer').send({ error: 'Unauthorized' });
        }
        req.account = current.account;
        req.mcpToken = current.token;
        const response = await handleMessage(message, { req, app });
        if (response) responses.push(response);
      }
      if (!responses.length) return reply.code(202).send();
      return reply.send(responses);
    }

    const response = await handleMessage(body, { req, app });
    if (!response) return reply.code(202).send();
    return reply.send(response);
  });
}
