import '../support/unit-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
for (const key of ['HOST', 'ADMIN_HOST', 'TRUSTED_PROXIES', 'ADMIN_TRUSTED_PROXIES', 'COOKIE_SECURE']) delete process.env[key];
const { config, parseTrustedProxies, trustProxySetting } = await import('../../src/config.js');

test('proxy lists default to no trust and accept only explicit IPs and CIDRs', () => {
  assert.deepEqual(parseTrustedProxies(''), []);
  assert.equal(trustProxySetting([]), false);
  const ips = parseTrustedProxies(' 127.0.0.1, 2001:db8::1, 192.0.2.0/24, 127.0.0.1 ');
  assert.deepEqual(ips, ['127.0.0.1', '2001:db8::1', '192.0.2.0/24']);
  assert.deepEqual(trustProxySetting(ips), ips);
  for (const invalid of ['true', 'loopback', 'example.com', '192.0.2.1/0', '::/0', '192.0.2.1/33', '::1/129', '192.0.2.1/', '1.2.3.4/24/2']) {
    assert.throws(() => parseTrustedProxies(invalid, 'ADMIN_TRUSTED_PROXIES'), /ADMIN_TRUSTED_PROXIES/);
  }
});

test('native customer and admin defaults are loopback with separate empty proxy lists', () => {
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.adminHost, '127.0.0.1');
  assert.deepEqual(config.trustedProxies, []);
  assert.deepEqual(config.adminTrustedProxies, []);
  assert.equal(config.cookieSecure, true);
});
