import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startStack } from '../support/stack.mjs';

test('MCP is off by default without affecting the customer portal', async () => {
  const stack = await startStack();
  try {
    const user = await stack.customerWith('mcp-disabled@example.com');
    assert.equal((await user.get('/api/account')).json.mcpEnabled, false);
    assert.equal((await user.get('/api/vms')).status, 200);
    assert.equal((await user.get('/api/account/mcp-tokens')).status, 404);
    assert.equal((await user.post('/api/account/mcp-tokens', { name: 'off' })).status, 404);
    assert.equal((await user.del('/api/account/mcp-tokens/1')).status, 404);
    assert.equal((await user.post('/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 404);
    assert.equal((await user.get('/mcp')).status, 404);
  } finally { await stack.stop(); }
});
