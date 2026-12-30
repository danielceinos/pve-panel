import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { startStack, ADMIN } from '../support/stack.mjs';

const headers = (ip) => ({
  host: 'panel.example.com',
  'x-forwarded-host': 'panel.example.com',
  'x-forwarded-for': ip,
  'x-forwarded-proto': 'https',
});

async function login(url, ip) {
  return fetch(`${url}/api/auth/login`, {
    method: 'POST',
    headers: { ...headers(ip), 'content-type': 'application/json' },
    body: JSON.stringify(ADMIN),
  });
}

async function passkeys(url, ip) {
  const response = await fetch(`${url}/api/auth/options`, { headers: headers(ip) });
  return (await response.json()).passkeys;
}

function auditIps(stack, action) {
  const db = new DatabaseSync(path.join(stack.dir, 'panel.db'), { readOnly: true });
  try { return db.prepare('SELECT ip FROM audit_log WHERE action = ? ORDER BY id').all(action).map((r) => r.ip); }
  finally { db.close(); }
}

test('direct clients use their socket address and scheme for both portals', async () => {
  const stack = await startStack({ env: { SIGNIN_RATE_LIMIT: '1', COOKIE_SECURE: 'true' } });
  try {
    assert.equal(await passkeys(stack.customerUrl, '198.51.100.10'), false);
    assert.equal(await passkeys(stack.adminUrl, '198.51.100.10'), false);
    const first = await login(stack.customerUrl, '198.51.100.10');
    assert.equal(first.status, 200);
    assert.match(first.headers.get('set-cookie'), /\bSecure\b/i);
    assert.equal((await login(stack.customerUrl, '198.51.100.11')).status, 429);
    assert.deepEqual(auditIps(stack, 'login'), ['127.0.0.1']);
  } finally { await stack.stop(); }
});

test('customer proxy trust preserves forwarded client address and scheme, independent of admin', async () => {
  const stack = await startStack({ env: { TRUSTED_PROXIES: '127.0.0.1/32', SIGNIN_RATE_LIMIT: '1' } });
  try {
    assert.equal(await passkeys(stack.customerUrl, '198.51.100.10'), true);
    assert.equal(await passkeys(stack.adminUrl, '198.51.100.10'), false);
    assert.equal((await login(stack.customerUrl, '198.51.100.10')).status, 200);
    assert.equal((await login(stack.customerUrl, '198.51.100.11')).status, 200);
    assert.equal((await login(stack.customerUrl, '198.51.100.10')).status, 429);
    assert.deepEqual(auditIps(stack, 'login'), ['198.51.100.10', '198.51.100.11']);
    assert.equal((await login(stack.adminUrl, '198.51.100.10')).status, 200);
    assert.equal((await login(stack.adminUrl, '198.51.100.11')).status, 429);
    assert.deepEqual(auditIps(stack, 'admin_login'), ['127.0.0.1']);
  } finally { await stack.stop(); }
});

test('admin trust is configured independently', async () => {
  const stack = await startStack({ env: { ADMIN_TRUSTED_PROXIES: '127.0.0.1' } });
  try {
    assert.equal(await passkeys(stack.customerUrl, '198.51.100.10'), false);
    assert.equal(await passkeys(stack.adminUrl, '198.51.100.10'), true);
    assert.equal((await login(stack.adminUrl, '198.51.100.10')).status, 200);
    assert.deepEqual(auditIps(stack, 'admin_login'), ['198.51.100.10']);
  } finally { await stack.stop(); }
});

test('a configured CIDR does not trust a different connecting address', async () => {
  const stack = await startStack({ env: { TRUSTED_PROXIES: '192.0.2.0/24', SIGNIN_RATE_LIMIT: '1' } });
  try {
    assert.equal(await passkeys(stack.customerUrl, '198.51.100.10'), false);
    assert.equal((await login(stack.customerUrl, '198.51.100.10')).status, 200);
    assert.equal((await login(stack.customerUrl, '198.51.100.11')).status, 429);
    assert.deepEqual(auditIps(stack, 'login'), ['127.0.0.1']);
  } finally { await stack.stop(); }
});
