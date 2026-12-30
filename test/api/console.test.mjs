import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import WebSocket from 'ws';
import { startStack, waitFor } from '../support/stack.mjs';

test('an assigned guest can open its browser console', { timeout: 20_000 }, async (t) => {
  const stack = await startStack();
  t.after(() => stack.stop());
  const user = await stack.customerWith('console@example.com');
  const admin = await stack.adminSession();
  const assignment = await admin.put('/api/admin/vms/101', { userId: user.userId });
  assert.equal(assignment.status, 200, assignment.text);
  assert.equal((await user.post('/api/vms/101/power/start')).status, 200);
  await waitFor(() => stack.mock.vms.get(101).status === 'running');

  const ticket = await user.post('/api/vms/101/console');
  assert.equal(ticket.status, 200, ticket.text);
  assert.equal(ticket.headers.get('cache-control'), 'no-store');

  const address = new URL(`/api/console/${ticket.json.session}`, stack.customerUrl);
  address.protocol = 'ws:';
  const cookie = [...user.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
  const socket = new WebSocket(address, { headers: { cookie, origin: stack.customerUrl } });
  try {
    const [hello] = await once(socket, 'message', { signal: AbortSignal.timeout(5_000) });
    assert.equal(hello.toString(), 'RFB 003.008\n');
    const closed = once(socket, 'close', { signal: AbortSignal.timeout(5_000) });
    assert.equal((await user.post('/api/auth/logout')).status, 204);
    assert.equal((await closed)[0], 4001);
  } finally {
    socket.terminate();
  }
});
