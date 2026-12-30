// Session and pending sign-in invalidation after account security changes.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startStack, Session, totp } from '../support/stack.mjs';

let stack;
let admin;
const password = 'another-long-password';
const copy = (session) => {
  const s = new Session(session.base);
  s.cookies = new Map(session.cookies);
  return s;
};
const claims = (s) => JSON.parse(Buffer.from(s.cookies.get('panel_session').split('.')[1], 'base64url'));
function sign(payload) {
  const enc = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const unsigned = `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc(payload)}`;
  const signature = crypto.createHmac('sha256', 'test-secret-test-secret-test-secret').update(unsigned).digest('base64url');
  return `${unsigned}.${signature}`;
}

before(async () => {
  stack = await startStack({ env: { SIGNIN_RATE_LIMIT: '200' } });
  admin = await stack.adminSession();
});
after(async () => { await stack?.stop(); });

test('logout revokes only the current server session and legacy cookies fail closed', async () => {
  const first = await stack.customerWith('session-logout@example.com');
  const duplicate = copy(first);
  const other = stack.customer();
  assert.equal((await other.post('/api/auth/login', { email: 'session-logout@example.com', password })).status, 200);
  const legacy = copy(first);
  const oldClaims = claims(legacy);
  delete oldClaims.sid;
  delete oldClaims.sv;
  legacy.cookies.set('panel_session', sign(oldClaims));
  assert.equal((await legacy.get('/api/auth/me')).status, 401);
  assert.equal((await first.post('/api/auth/logout')).status, 204);
  assert.equal((await duplicate.get('/api/auth/me')).status, 401);
  assert.equal((await other.get('/api/auth/me')).status, 200);
  const signedToken = other.cookies.get('panel_session');
  const logout = await fetch(`${stack.customerUrl}/api/auth/logout`, {
    method: 'POST', headers: { authorization: `Bearer ${signedToken}` },
  });
  assert.equal(logout.status, 204);
  assert.equal((await other.get('/api/auth/me')).status, 401);
});

test('password reset invalidates sessions in both portals and new credentials work', async () => {
  const created = await admin.post('/api/admin/users', { email: 'session-admin@example.com', password, isAdmin: true });
  const c = stack.customer();
  const a = stack.admin();
  assert.equal((await c.post('/api/auth/login', { email: 'session-admin@example.com', password })).status, 200);
  assert.equal((await a.post('/api/auth/login', { email: 'session-admin@example.com', password })).status, 200);
  const newPassword = 'a-new-long-password';
  assert.equal((await admin.patch(`/api/admin/users/${created.json.id}`, { password: newPassword })).status, 200);
  assert.equal((await c.get('/api/auth/me')).status, 401);
  assert.equal((await a.get('/api/auth/me')).status, 401);
  assert.equal((await c.post('/api/auth/login', { email: 'session-admin@example.com', password })).status, 401);
  assert.equal((await c.post('/api/auth/login', { email: 'session-admin@example.com', password: newPassword })).status, 200);
});

test('2FA changes revoke other sessions and rotation preserves the original sign-in time', async () => {
  const first = await stack.customerWith('session-mfa@example.com');
  const other = stack.customer();
  assert.equal((await other.post('/api/auth/login', { email: 'session-mfa@example.com', password })).status, 200);
  const payload = claims(first);
  payload.iat = Math.floor(Date.now() / 1000) - 1800;
  first.cookies.set('panel_session', sign(payload));
  const before = claims(first);
  const setup = await first.post('/api/account/2fa/setup');
  const activated = await first.post('/api/account/2fa/activate', { code: totp(setup.json.key) });
  assert.equal(activated.status, 200, activated.text);
  assert.equal((await other.get('/api/auth/me')).status, 401);
  assert.equal((await first.get('/api/auth/me')).status, 200);
  assert.equal(claims(first).iat, before.iat);
  assert.equal(claims(first).exp, before.exp);
  const oldSession = await first.post('/api/account/mcp-tokens', { name: 'Needs confirmation' });
  assert.equal(oldSession.status, 403);
  assert.equal(oldSession.json.needPassword, true);

  const pending = stack.customer();
  assert.equal((await pending.post('/api/auth/login', { email: 'session-mfa@example.com', password })).json.twoFactor, 'verify');
  const duplicate = copy(pending);
  assert.equal((await pending.post('/api/auth/logout')).status, 204);
  assert.equal((await duplicate.post('/api/auth/2fa/verify', { code: activated.json.recoveryCodes[0] })).status, 401);

  const pending2 = stack.customer();
  await pending2.post('/api/auth/login', { email: 'session-mfa@example.com', password });
  assert.equal((await first.post('/api/account/2fa/disable', { code: activated.json.recoveryCodes[1] })).status, 200);
  assert.equal((await pending2.post('/api/auth/2fa/verify', { code: activated.json.recoveryCodes[2] })).status, 401);
  assert.equal((await first.get('/api/auth/me')).status, 200);
  assert.equal(claims(first).iat, before.iat);
});

test('requiring 2FA, resetting it from CLI and revoking admin rights invalidate old sessions', async () => {
  const created = await admin.post('/api/admin/users', { email: 'session-policy@example.com', password, isAdmin: true });
  const c = stack.customer();
  const a = stack.admin();
  await c.post('/api/auth/login', { email: 'session-policy@example.com', password });
  await a.post('/api/auth/login', { email: 'session-policy@example.com', password });
  assert.equal((await admin.patch(`/api/admin/users/${created.json.id}`, { totpRequired: true })).status, 200);
  assert.equal((await c.get('/api/auth/me')).status, 401);
  assert.equal((await a.get('/api/auth/me')).status, 401);
  assert.equal((await c.post('/api/auth/login', { email: 'session-policy@example.com', password })).json.twoFactor, 'setup');
  const setup = await c.post('/api/auth/2fa/setup');
  const activated = await c.post('/api/auth/2fa/activate', { code: totp(setup.json.key) });
  assert.equal(activated.status, 200);
  const pending = stack.customer();
  await pending.post('/api/auth/login', { email: 'session-policy@example.com', password });
  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/reset-2fa.js', 'session-policy@example.com'], {
    cwd: path.resolve('.'),
    env: { ...process.env, DOTENV_CONFIG_PATH: path.join(stack.dir, 'missing.env'), DB_PATH: path.join(stack.dir, 'panel.db'),
      JWT_SECRET: 'test-secret-test-secret-test-secret', PVE_URL: 'https://localhost', PVE_TOKEN_ID: 'test', PVE_TOKEN_SECRET: 'test' },
  });
  assert.equal((await c.get('/api/auth/me')).status, 401);
  assert.equal((await pending.post('/api/auth/2fa/verify', { code: activated.json.recoveryCodes[0] })).status, 401);
  assert.equal((await admin.patch(`/api/admin/users/${created.json.id}`, { totpRequired: false })).status, 200);
  assert.equal((await a.post('/api/auth/login', { email: 'session-policy@example.com', password })).status, 200);
  assert.equal((await admin.patch(`/api/admin/users/${created.json.id}`, { isAdmin: false })).status, 200);
  assert.equal((await a.get('/api/auth/me')).status, 401);
  assert.equal((await admin.patch(`/api/admin/users/${created.json.id}`, { isAdmin: true })).status, 200);
  assert.equal((await a.get('/api/auth/me')).status, 401);
});

test('a password reset and an admin 2FA reset end pending sign-ins', async () => {
  const created = await admin.post('/api/admin/users', { email: 'pending-reset@example.com', password, requireTotp: true });
  const pending = stack.customer();
  assert.equal((await pending.post('/api/auth/login', { email: 'pending-reset@example.com', password })).json.twoFactor, 'setup');
  const oldSetup = await pending.post('/api/auth/2fa/setup');
  assert.equal((await admin.patch(`/api/admin/users/${created.json.id}`, { password: 'a-new-long-password' })).status, 200);
  assert.equal((await pending.post('/api/auth/2fa/setup')).status, 401);
  assert.equal((await pending.post('/api/auth/login', { email: 'pending-reset@example.com', password: 'a-new-long-password' })).json.twoFactor, 'setup');
  assert.equal((await pending.post('/api/auth/2fa/activate', { code: totp(oldSetup.json.key) })).status, 400);
  assert.equal((await admin.patch(`/api/admin/users/${created.json.id}`, { resetTotp: true })).status, 200);
  assert.equal((await pending.post('/api/auth/2fa/setup')).status, 401);
});
