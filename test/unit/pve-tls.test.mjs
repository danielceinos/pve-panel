// Proxmox connection security: strict HTTPS/TLS defaults, explicit dev opt-in,
// shared API/console TLS identity and no redirects carrying the API token.
import '../support/unit-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { WebSocketServer } from 'ws';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function runNode(env, code) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pve-tls-test-'));
  const r = spawnSync(process.execPath, [
    '--disable-warning=ExperimentalWarning', '--input-type=module', '--eval', code,
  ], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME ?? dir,
      DOTENV_CONFIG_PATH: path.join(dir, 'no-such.env'),
      JWT_SECRET: 'unit-test-secret-unit-test-secret',
      PVE_TOKEN_ID: 'panel@pve!panel',
      PVE_TOKEN_SECRET: 'x',
      ...env,
    },
    encoding: 'utf8',
  });
  fs.rmSync(dir, { recursive: true, force: true });
  return { status: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
}

function config(env) {
  return runNode(env, "import { config } from './src/config.js'; "
    + 'console.log(JSON.stringify({ url: config.pve.url, verifyTls: config.pve.verifyTls, caFile: config.pve.caFile }));');
}
function accepts(env) {
  const r = config(env);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}
function rejects(env, pattern) {
  const r = config(env);
  assert.notEqual(r.status, 0, `expected config to fail; stdout: ${r.stdout}`);
  assert.match(r.stderr, pattern);
}

test('accepts https in production and normalizes the base URL', () => {
  const cfg = accepts({
    NODE_ENV: 'production',
    PVE_URL: 'https://pve.example.com:8006///',
    PVE_CA_FILE: '/etc/pve/pve-root-ca.pem',
  });
  assert.deepEqual(cfg, {
    url: 'https://pve.example.com:8006',
    verifyTls: true,
    caFile: '/etc/pve/pve-root-ca.pem',
  });
});

test('refuses plain http by default, including native installs without NODE_ENV', () => {
  rejects({ NODE_ENV: 'production', PVE_URL: 'http://pve.example.com:8006' }, /https:\/\//);
  rejects({ PVE_URL: 'http://pve.example.com:8006' }, /https:\/\//);
});

test('refuses disabled certificate verification by default', () => {
  rejects({
    NODE_ENV: 'production',
    PVE_URL: 'https://pve.example.com:8006',
    PVE_VERIFY_TLS: 'false',
  }, /PVE_VERIFY_TLS=false/);
  rejects({
    PVE_URL: 'https://pve.example.com:8006',
    PVE_VERIFY_TLS: 'false',
  }, /PVE_VERIFY_TLS=false/);
  rejects({
    PVE_URL: 'https://pve.example.com:8006',
    NODE_TLS_REJECT_UNAUTHORIZED: '0',
  }, /NODE_TLS_REJECT_UNAUTHORIZED=0/);
});

test('refuses the insecure opt-in outside explicit development/test mode', () => {
  rejects({
    NODE_ENV: 'production',
    PVE_URL: 'http://pve.example.com:8006',
    PVE_ALLOW_INSECURE: 'true',
  }, /PVE_ALLOW_INSECURE=true/);
  rejects({
    PVE_URL: 'http://pve.example.com:8006',
    PVE_ALLOW_INSECURE: 'true',
  }, /PVE_ALLOW_INSECURE=true/);
});

test('allows http and disabled verification only in explicit dev/test mode', () => {
  for (const nodeEnv of ['development', 'test']) {
    const cfg = accepts({
      NODE_ENV: nodeEnv,
      PVE_ALLOW_INSECURE: 'true',
      PVE_URL: 'http://127.0.0.1:8006/',
      PVE_VERIFY_TLS: 'false',
    });
    assert.deepEqual(cfg, { url: 'http://127.0.0.1:8006', verifyTls: false, caFile: null });
  }
});

test('validates PVE_URL shape and rejects credentials, paths, queries and other schemes', () => {
  const base = { NODE_ENV: 'production' };
  rejects({ ...base, PVE_URL: 'not a url' }, /valid URL/);
  rejects({ ...base, PVE_URL: 'ftp://pve.example.com:8006' }, /https:\/\//);
  rejects({ ...base, PVE_URL: 'https://user:pass@pve.example.com:8006' }, /username or password/);
  rejects({ ...base, PVE_URL: 'https://pve.example.com:8006/api2/json' }, /path, query or fragment/);
  rejects({ ...base, PVE_URL: 'https://pve.example.com:8006/?x=1' }, /path, query or fragment/);
  rejects({ ...base, PVE_URL: 'https://pve.example.com:8006/#x' }, /path, query or fragment/);
});

test('API and console use the configured https origin and the same CA', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pve-tls-ca-'));
  const caFile = path.join(dir, 'ca.pem');
  fs.writeFileSync(caFile, 'test-ca-marker\n');
  const code = "const pve = await import('./src/pve.js'); console.log(JSON.stringify({ "
    + 'rejectUnauthorized: pve.tlsOptions.rejectUnauthorized, '
    + 'ca: pve.tlsOptions.ca ? pve.tlsOptions.ca.toString().trim() : null, '
    + "ws: pve.pveWebSocketUrl('/nodes/pve1/qemu/102/vncwebsocket').href }));";
  const r = runNode({
    NODE_ENV: 'production',
    PVE_URL: 'https://pve.example.com:8006',
    PVE_CA_FILE: caFile,
  }, code);
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), {
    rejectUnauthorized: true,
    ca: 'test-ca-marker',
    ws: 'wss://pve.example.com:8006/api2/json/nodes/pve1/qemu/102/vncwebsocket',
  });
});

test('verified HTTPS API and console WebSocket connect with the configured CA', async () => {
  // This public fixture key is for the local test server only, never for deployment.
  const fixture = path.join(root, 'test/fixtures/pve-tls');
  const caFile = path.join(fixture, 'test-cert.pem');
  const requests = [];
  const server = https.createServer({
    cert: fs.readFileSync(caFile), key: fs.readFileSync(path.join(fixture, 'test-key.pem')),
  }, (req, res) => {
    requests.push({ path: req.url, auth: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: { version: '9.0.6' } }));
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    requests.push({ path: req.url, auth: req.headers.authorization });
    wss.handleUpgrade(req, socket, head, (ws) => { ws.send('console-ready'); ws.close(); });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const childCode = `
    import assert from 'node:assert/strict';
    import WebSocket from 'ws';
    import { pve, probe, pveWebSocketUrl, tlsOptions, authHeader } from './src/pve.js';
    assert.deepEqual(await pve.get('/version'), { version: '9.0.6' });
    assert.equal((await probe('/version')).ok, true);
    assert.deepEqual((await (await pve.stream('/version')).json()).data, { version: '9.0.6' });
    const ws = new WebSocket(pveWebSocketUrl('/nodes/pve1/qemu/102/vncwebsocket'), ['binary'], {
      ...tlsOptions, headers: { Authorization: authHeader }, followRedirects: false,
    });
    assert.equal(await new Promise((resolve, reject) => {
      ws.once('message', data => resolve(data.toString())); ws.once('error', reject);
    }), 'console-ready');
    await new Promise(resolve => ws.once('close', resolve));
  `;
  try {
    await promisify(execFile)(process.execPath, ['--input-type=module', '--eval', childCode], {
      cwd: root, timeout: 10_000,
      env: {
        PATH: process.env.PATH, DOTENV_CONFIG_PATH: path.join(fixture, 'no-such.env'),
        NODE_ENV: 'production', JWT_SECRET: 'unit-test-secret-unit-test-secret',
        PVE_URL: `https://127.0.0.1:${server.address().port}`, PVE_CA_FILE: caFile,
        PVE_TOKEN_ID: 'panel@pve!panel', PVE_TOKEN_SECRET: 'x',
      },
    });
    assert.equal(requests.length, 4);
    assert.ok(requests.every((r) => r.auth === 'PVEAPIToken=panel@pve!panel=x'));
    assert.equal(requests[3].path, '/api2/json/nodes/pve1/qemu/102/vncwebsocket');
  } finally {
    wss.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('redirects are not followed, so the token is not sent to another destination', async () => {
  let destinationHits = 0;
  let sourceHits = 0;
  const destination = http.createServer((req, res) => {
    destinationHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: { version: '9.0.6' } }));
  });
  const source = http.createServer((req, res) => {
    sourceHits += 1;
    const target = `http://127.0.0.1:${destination.address().port}${req.url}`;
    res.writeHead(302, { location: target });
    res.end();
  });
  await new Promise((r) => destination.listen(0, '127.0.0.1', r));
  await new Promise((r) => source.listen(0, '127.0.0.1', r));
  const sourceUrl = `http://127.0.0.1:${source.address().port}`;
  process.env.PVE_URL = sourceUrl;

  try {
    const pve = await import('../../src/pve.js');
    const probed = await pve.probe('/version');
    assert.equal(probed.ok, false);
    assert.equal(probed.status, 302);

    await assert.rejects(pve.pve.get('/version'), (err) => (
      err instanceof pve.PveError && err.statusCode === 502 && /redirect/.test(err.message)
    ));
    await assert.rejects(pve.pve.stream('/version'), (err) => (
      err instanceof pve.PveError && err.statusCode === 502 && /redirect/.test(err.message)
    ));

    assert.ok(sourceHits >= 3);
    assert.equal(destinationHits, 0);

    const ws = pve.pveWebSocketUrl('/nodes/pve1/qemu/102/vncwebsocket');
    assert.equal(ws.protocol, 'ws:');
    assert.equal(ws.host, new URL(sourceUrl).host);
    assert.equal(ws.pathname, '/api2/json/nodes/pve1/qemu/102/vncwebsocket');
  } finally {
    source.closeAllConnections?.();
    destination.closeAllConnections?.();
    await new Promise((r) => source.close(r));
    await new Promise((r) => destination.close(r));
  }
});
