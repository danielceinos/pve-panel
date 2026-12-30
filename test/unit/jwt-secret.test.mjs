import '../support/unit-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { weakJwtSecretReason } from '../../src/jwt-secret.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const configWith = (secret) => spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./src/config.js')"], {
  cwd: root,
  env: { ...process.env, DOTENV_CONFIG_PATH: path.join(root, 'no-such.env'), JWT_SECRET: secret },
  encoding: 'utf8',
});

test('known placeholders and short values are weak', () => {
  for (const weak of [
    'change-me', 'changeme', 'replace-with-a-long-random-secret', 'your-secret',
    'secret', 'example-secret', 'short', 'x'.repeat(31), 'a'.repeat(64),
  ]) {
    assert.ok(weakJwtSecretReason(weak), weak);
  }
});

test('long random-looking values are accepted', () => {
  for (const strong of [
    'e0dfe3aeae1f31814163d2a255674ae2ff93b5239f681043efa8d64d8bbd230be2aa56b5ff3eb8e0bb64912ed4d8a768',
    'bc12b2455a965e1c027a8127702990d24194a5eedb16b7861a870d3953d51060dc1f0b17207509957498377db2e898c7',
  ]) {
    assert.equal(weakJwtSecretReason(strong), null, strong);
  }
});

test('config refuses to load with a weak signing secret', () => {
  const r = configWith('change-me');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /JWT_SECRET is too weak/);
  assert.match(r.stderr, /openssl rand -base64 48/);
});

test('config loads with a strong signing secret', () => {
  const r = configWith('e0dfe3aeae1f31814163d2a255674ae2ff93b5239f681043efa8d64d8bbd230be2aa56b5ff3eb8e0bb64912ed4d8a768');
  assert.equal(r.status, 0, r.stderr);
});
