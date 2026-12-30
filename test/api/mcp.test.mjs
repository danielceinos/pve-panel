// MCP access: personal tokens in the account page, bearer auth on /mcp,
// JSON-RPC (initialize, tools/list, tools/call) and user ownership checks.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { startStack, waitFor } from '../support/stack.mjs';

let stack;
let lena;
let tom;
let token;       // main token for the MCP tests
let tokenId;
let mcpId = 0;

const rpc = async (authToken, body, headers = {}) => {
  const res = await fetch(`${stack.customerUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(authToken ? { authorization: `Bearer ${authToken}` } : {}),
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  return { status: res.status, json, text, headers: res.headers };
};

const callTool = async (name, args = {}) => {
  const r = await rpc(token, { jsonrpc: '2.0', id: ++mcpId, method: 'tools/call', params: { name, arguments: args } });
  assert.equal(r.status, 200, r.text);
  assert.ok(r.json?.result, r.text);
  return r.json.result;
};
const toolData = (result) => {
  assert.equal(result.isError, undefined, result.content?.[0]?.text);
  return JSON.parse(result.content[0].text);
};

before(async () => {
  stack = await startStack({ env: { MCP_ENABLED: 'true' } });
  await stack.offerTemplates();
  const admin = await stack.adminSession();
  lena = await stack.customerWith('mcp-lena@example.com', { limits: {} });
  tom = await stack.customerWith('mcp-tom@example.com');
  assert.equal((await admin.put('/api/admin/vms/101', { userId: lena.userId, label: 'MCP web' })).status, 200);
  assert.equal((await admin.put('/api/admin/vms/102', { userId: tom.userId })).status, 200);
  assert.equal((await admin.put('/api/admin/settings/backups', { enabled: true, storage: 'pbs', maxPerServer: 3 })).status, 200);
});
after(async () => { await stack?.stop(); });

test('account tokens: secret shown once, hashed in the database, listable and revocable only by the owner', async () => {
  assert.deepEqual((await lena.get('/api/account/mcp-tokens')).json, { tokens: [], maxDays: 30 });
  assert.equal((await stack.customer().get('/api/account/mcp-tokens')).status, 401);

  const created = await lena.post('/api/account/mcp-tokens', { name: 'Claude Desktop', scope: 'write', password: 'another-long-password' });
  assert.equal(created.status, 201, created.text);
  assert.match(created.json.token, /^pvep_[A-Za-z0-9_-]{43}$/);
  assert.equal(created.json.prefix, created.json.token.slice(0, 12));
  assert.equal(created.json.name, 'Claude Desktop');
  assert.equal(created.json.scope, 'write');
  assert.ok(created.json.expiresAt);
  token = created.json.token;
  tokenId = created.json.id;

  const list = (await lena.get('/api/account/mcp-tokens')).json;
  assert.equal(list.tokens.length, 1);
  assert.equal(list.tokens[0].prefix, created.json.prefix);
  assert.equal(list.tokens[0].lastUsedAt, null);
  assert.equal(JSON.stringify(list).includes(token), false, 'the token itself is never listed');

  const files = fs.readdirSync(stack.dir).filter((f) => f.startsWith('panel.db'));
  const raw = files.map((f) => fs.readFileSync(path.join(stack.dir, f))).map((b) => b.toString('latin1')).join('');
  assert.equal(raw.includes(token), false, 'no plaintext token in the database files');

  // another user cannot remove the token, nor use it as a panel session
  assert.equal((await tom.del(`/api/account/mcp-tokens/${tokenId}`)).status, 404);
  const asSession = await fetch(`${stack.customerUrl}/api/vms`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(asSession.status, 401);
});

test('MCP endpoint: bearer auth required; initialize, ping, tools/list and protocol errors', async () => {
  const init = {
    jsonrpc: '2.0',
    id: ++mcpId,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
  };
  assert.equal((await rpc(null, init)).status, 401);
  assert.equal((await rpc('pvep_not-a-real-token', init)).status, 401);
  assert.equal((await fetch(`${stack.customerUrl}/mcp`)).status, 405);

  const started = await rpc(token, init);
  assert.equal(started.status, 200, started.text);
  assert.equal(started.json.result.protocolVersion, '2025-06-18');
  assert.equal(started.json.result.serverInfo.name, 'pve-panel');
  assert.ok(started.json.result.capabilities.tools);

  const notification = await rpc(token, { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notification.status, 202);
  assert.equal(notification.text, '');

  const ping = await rpc(token, { jsonrpc: '2.0', id: ++mcpId, method: 'ping' });
  assert.deepEqual(ping.json, { jsonrpc: '2.0', id: mcpId, result: {} });

  const tools = await rpc(token, { jsonrpc: '2.0', id: ++mcpId, method: 'tools/list' });
  const names = tools.json.result.tools.map((t) => t.name);
  for (const expected of ['list_servers', 'get_server', 'create_server', 'power_server', 'list_snapshots', 'create_snapshot',
    'list_backups', 'create_backup', 'restore_backup', 'delete_backup', 'get_task']) {
    assert.ok(names.includes(expected), `tool ${expected} listed`);
  }
  assert.equal(tools.json.result.tools.find((t) => t.name === 'list_servers').annotations.readOnlyHint, true);

  const unknown = await rpc(token, { jsonrpc: '2.0', id: ++mcpId, method: 'does/not/exist' });
  assert.equal(unknown.json.error.code, -32601);
  const unknownTool = await rpc(token, { jsonrpc: '2.0', id: ++mcpId, method: 'tools/call', params: { name: 'nope' } });
  assert.equal(unknownTool.json.error.code, -32602);
  const bad = await rpc(token, 'not json', { 'content-type': 'application/json' });
  assert.equal(bad.status, 400);
});

test('tools act as the token owner: own servers, power, tasks, snapshots and backups', { timeout: 90_000 }, async () => {
  const servers = toolData(await callTool('list_servers'));
  assert.deepEqual(servers.map((s) => s.vmid), [101]);

  const detail = toolData(await callTool('get_server', { vmid: 101 }));
  assert.equal(detail.vmid, 101);
  assert.equal(detail.name, 'MCP web');

  // someone else's server is hidden exactly like in the panel
  const forbidden = await callTool('get_server', { vmid: 102 });
  assert.equal(forbidden.isError, true);
  assert.match(forbidden.content[0].text, /Server not found/);

  const account = toolData(await callTool('get_account'));
  assert.equal(account.canCreate, true);
  const templates = toolData(await callTool('list_templates'));
  assert.ok(templates.some((t) => t.id === 9000));

  // power + task polling
  const started = toolData(await callTool('power_server', { vmid: 101, action: 'start' }));
  assert.ok(started.task.startsWith('UPID:'));
  await waitFor(async () => toolData(await callTool('get_server', { vmid: 101 })).status === 'running',
    { what: 'server started via MCP' });
  await waitFor(async () => toolData(await callTool('get_task', { upid: started.task })).done,
    { what: 'MCP task finished' });

  // snapshots
  const snap = toolData(await callTool('create_snapshot', { vmid: 101, name: 'mcp_snap', description: 'from MCP' }));
  assert.ok(snap.task.startsWith('UPID:'));
  await waitFor(async () => toolData(await callTool('list_snapshots', { vmid: 101 })).some((s) => s.name === 'mcp_snap'),
    { what: 'snapshot via MCP' });
  const otherSnap = await callTool('delete_snapshot', { vmid: 102, name: 'mcp_snap' });
  assert.equal(otherSnap.isError, true);
  assert.match(otherSnap.content[0].text, /Server not found/);
  const rolled = toolData(await callTool('rollback_snapshot', { vmid: 101, name: 'mcp_snap' }));
  assert.ok(rolled.task.startsWith('UPID:'));
  await waitFor(async () => toolData(await callTool('get_task', { upid: rolled.task })).done,
    { what: 'snapshot rollback via MCP' });
  await callTool('delete_snapshot', { vmid: 101, name: 'mcp_snap' });
  await waitFor(async () => !toolData(await callTool('list_snapshots', { vmid: 101 })).some((s) => s.name === 'mcp_snap'),
    { what: 'snapshot deleted via MCP' });

  // backups: create a job, watch it finish, list it and delete it again
  const beforeBackups = toolData(await callTool('list_backups', { vmid: 101 }));
  assert.equal(beforeBackups.available, true);
  const job = toolData(await callTool('create_backup', { vmid: 101 }));
  assert.equal(job.action, 'backup');
  const done = await waitFor(async () => {
    const info = toolData(await callTool('list_backups', { vmid: 101 }));
    return info.job?.id === job.id && info.job.state === 'done' ? info : null;
  }, { timeout: 60_000, interval: 300, what: 'backup job via MCP' });
  const backupId = done.backups.find((b) => b.id === done.job.volid)?.id;
  assert.ok(backupId, 'backup listed');
  await callTool('delete_backup', { vmid: 101, id: backupId });
  assert.equal(toolData(await callTool('list_backups', { vmid: 101 })).backups.some((b) => b.id === backupId), false);

  // customer-created actions follow the same rules: an assigned server cannot be deleted
  const del = await callTool('delete_server', { vmid: 101 });
  assert.equal(del.isError, true);
  assert.match(del.content[0].text, /set up for you by your provider/);

  const auditLog = (await (await stack.adminSession()).get('/api/admin/audit?limit=100')).json;
  assert.ok(auditLog.some((a) => a.action === 'mcp_tool_call' && a.detail.includes('list_servers')));
  const tokens = (await lena.get('/api/account/mcp-tokens')).json.tokens;
  assert.ok(tokens[0].lastUsedAt, 'last use recorded');
});

test('creating a server through MCP runs the normal provisioning job', { timeout: 90_000 }, async () => {
  const created = toolData(await callTool('create_server', {
    hostname: 'mcp-box', templateId: 9000, cores: 1, memoryMb: 1024, diskGb: 10, username: 'ops', password: 'supersecret-123',
  }));
  assert.ok(Number.isInteger(created.vmid));
  const settled = await stack.serverSettled(lena, created.vmid);
  assert.equal(settled.state, 'ready');
  assert.ok(toolData(await callTool('list_servers')).some((s) => s.vmid === created.vmid));
});

test('read-only tokens require a password and deny writes, including mixed batches', async () => {
  assert.equal((await lena.post('/api/account/mcp-tokens', { name: 'Read only' })).status, 403);
  assert.equal((await lena.post('/api/account/mcp-tokens', { name: 'Read only', password: 'wrong-password-123' })).status, 403);
  assert.equal((await lena.post('/api/account/mcp-tokens', { name: 'Bad expiry', password: 'another-long-password', expiresInDays: 31 })).status, 400);
  const created = await lena.post('/api/account/mcp-tokens', { name: 'Read only', password: 'another-long-password', expiresInDays: 1 });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.json.scope, 'read');
  const readToken = created.json.token;
  const tools = await rpc(readToken, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.ok(tools.json.result.tools.some((t) => t.name === 'list_servers'));
  assert.ok(!tools.json.result.tools.some((t) => t.name === 'power_server'));
  const batch = await rpc(readToken, [
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_account' } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'power_server', arguments: { vmid: 101, action: 'stop' } } },
  ]);
  assert.equal(batch.status, 200);
  assert.equal(batch.json[0].result.isError, undefined);
  assert.equal(batch.json[1].result.isError, true);
  assert.match(batch.json[1].result.content[0].text, /read-only/);
  assert.equal((await rpc(readToken, Array.from({ length: 21 }, (_, id) => ({ jsonrpc: '2.0', id, method: 'ping' })))).status, 400);
  const activity = (await (await stack.adminSession()).get('/api/admin/audit?limit=100')).json;
  assert.ok(activity.some((a) => a.action === 'mcp_tool_denied' && JSON.parse(a.detail).tokenId === created.json.id));
  assert.equal((await lena.del(`/api/account/mcp-tokens/${created.json.id}`)).status, 204);
});

test('expiry and administrator revocation stop token use', async () => {
  const admin = await stack.adminSession();
  const temporary = await tom.post('/api/account/mcp-tokens', { name: 'Temporary', password: 'another-long-password' });
  assert.equal(temporary.status, 201, temporary.text);
  const adminPath = `/api/admin/users/${tom.userId}/mcp-tokens/${temporary.json.id}`;
  assert.equal((await stack.admin().del(adminPath)).status, 401);
  assert.equal((await tom.del(adminPath)).status, 404);
  assert.equal((await admin.get(`/api/admin/users/${tom.userId}/mcp-tokens`)).json.tokens[0].id, temporary.json.id);
  const foreignOrigin = await fetch(`${stack.adminUrl}${adminPath}`, { method: 'DELETE', headers: {
    cookie: [...admin.cookies].map(([k, v]) => `${k}=${v}`).join('; '), origin: 'https://other.example',
  } });
  assert.equal(foreignOrigin.status, 403);
  assert.equal((await admin.del(`/api/admin/users/${lena.userId}/mcp-tokens/${temporary.json.id}`)).status, 404);
  assert.equal((await admin.del(adminPath)).status, 204);
  assert.equal((await rpc(temporary.json.token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);

  const expired = await tom.post('/api/account/mcp-tokens', { name: 'Expires', password: 'another-long-password' });
  assert.equal(expired.status, 201, expired.text);
  const fixtureDb = new DatabaseSync(path.join(stack.dir, 'panel.db'));
  try { fixtureDb.prepare("UPDATE mcp_tokens SET expires_at = datetime('now', '-1 day') WHERE id = ?").run(expired.json.id); }
  finally { fixtureDb.close(); }
  assert.equal((await rpc(expired.json.token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);

  const reset = await tom.post('/api/account/mcp-tokens', { name: 'Reset', password: 'another-long-password' });
  assert.equal(reset.status, 201, reset.text);
  assert.equal((await admin.patch(`/api/admin/users/${tom.userId}`, { password: 'new-password-12345' })).status, 200);
  assert.equal((await rpc(reset.json.token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
  assert.equal((await tom.post('/api/auth/login', { email: 'mcp-tom@example.com', password: 'new-password-12345' })).status, 200);
  const securityReset = await tom.post('/api/account/mcp-tokens', { name: 'Security reset', password: 'new-password-12345' });
  assert.equal(securityReset.status, 201, securityReset.text);
  assert.equal((await admin.patch(`/api/admin/users/${tom.userId}`, { resetTotp: true })).status, 200);
  assert.equal((await rpc(securityReset.json.token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
});

test('revoking a token stops MCP access; deleting the account removes its tokens', async () => {
  assert.equal((await lena.del(`/api/account/mcp-tokens/${tokenId}`)).status, 204);
  assert.equal((await rpc(token, { jsonrpc: '2.0', id: ++mcpId, method: 'ping' })).status, 401);

  const temp = await stack.customerWith('mcp-delete@example.com');
  const tempToken = (await temp.post('/api/account/mcp-tokens', { name: 'Temporary', password: 'another-long-password' })).json.token;
  assert.equal((await rpc(tempToken, { jsonrpc: '2.0', id: ++mcpId, method: 'ping' })).status, 200);
  const admin = await stack.adminSession();
  assert.equal((await admin.del(`/api/admin/users/${temp.userId}`)).status, 202);
  await waitFor(async () => !(await admin.get('/api/admin/users')).json.some((u) => u.id === temp.userId),
    { timeout: 60_000, what: 'customer deleted' });
  assert.equal((await rpc(tempToken, { jsonrpc: '2.0', id: ++mcpId, method: 'ping' })).status, 401);
});
