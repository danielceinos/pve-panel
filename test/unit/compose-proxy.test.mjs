// Set COMPOSE_BIN to a Docker Compose standalone binary to check the rendered
// models without a Docker daemon. All input files and dummy settings are copied
// to a temporary directory, never the developer's .env.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const compose = process.env.COMPOSE_BIN;

test('Compose models keep proxy trust and host ports separate', { skip: !compose }, () => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'panel-compose-'));
  try {
    fs.mkdirSync(path.join(dir, 'deploy'));
    for (const file of ['docker-compose.yml', 'docker-compose.caddy.yml', 'Caddyfile', 'deploy/docker-compose.yml', 'deploy/docker-compose.portainer.yml']) {
      fs.copyFileSync(path.join(root, file), path.join(dir, file));
    }
    const dummy = 'PANEL_DOMAIN=panel.example.com\nTRUSTED_PROXIES=\nADMIN_TRUSTED_PROXIES=\n';
    for (const file of ['.env', 'stack.env', 'deploy/.env', 'deploy/stack.env']) fs.writeFileSync(path.join(dir, file), dummy);
    const render = (files, extra = {}, profile = false) => JSON.parse(execFileSync(compose, [
      '--project-directory', dir, '--env-file', path.join(dir, '.env'),
      ...files.flatMap((f) => ['-f', path.join(dir, f)]),
      ...(profile ? ['--profile', 'https'] : []), 'config', '--format', 'json',
    ], { encoding: 'utf8', stdio: 'pipe', env: { PATH: process.env.PATH, HOME: process.env.HOME, ...extra } }));
    const ports = (service) => service.ports.map(({ host_ip, published, target, protocol }) => ({ host_ip, published, target, protocol }));
    const local = (port) => ({ host_ip: '127.0.0.1', published: String(port), target: port, protocol: 'tcp' });

    const base = render(['docker-compose.yml']);
    assert.deepEqual(ports(base.services.panel), [local(3000), local(3001)]);
    assert.equal(base.services.panel.environment.TRUSTED_PROXIES, '');
    assert.equal(base.services.panel.environment.ADMIN_TRUSTED_PROXIES, '');
    assert.equal(base.services.caddy, undefined);
    assert.equal(base.networks.proxy, undefined);

    for (const file of ['deploy/docker-compose.yml', 'deploy/docker-compose.portainer.yml']) {
      // This repository publishes no image: say so, instead of starting another project's
      assert.throws(() => render([file]), /PANEL_IMAGE is missing a value/);
      const image = { PANEL_IMAGE: 'ghcr.io/example/pve-panel:latest' };
      const model = render([file], image);
      assert.deepEqual(ports(model.services.panel), [local(3000), local(3001)]);
      assert.equal(model.services.panel.environment.TRUSTED_PROXIES, '');
      const lan = render([file], { ...image, PANEL_BIND: '192.0.2.5' });
      assert.equal(lan.services.panel.ports[0].host_ip, '192.0.2.5');
    }

    const files = ['docker-compose.yml', 'docker-compose.caddy.yml'];
    const https = render(files, { PANEL_BIND: '0.0.0.0' }, true);
    assert.deepEqual(ports(https.services.panel), [local(3001)]);
    assert.equal(https.services.panel.environment.TRUSTED_PROXIES, '172.30.0.10');
    assert.equal(https.services.panel.environment.ADMIN_TRUSTED_PROXIES, '');
    assert.equal(https.services.caddy.networks.proxy.ipv4_address, '172.30.0.10');
    assert.equal(https.services.panel.networks.proxy.ipv4_address, '172.30.0.20');
    assert.deepEqual(https.services.caddy.ports.map((p) => [p.published, p.protocol]), [['80', 'tcp'], ['443', 'tcp'], ['443', 'udp']]);
    const changed = render(files, {
      PANEL_PROXY_SUBNET: '192.0.2.0/24', PANEL_PROXY_CADDY_IP: '192.0.2.10', PANEL_PROXY_PANEL_IP: '192.0.2.20',
    }, true);
    assert.equal(changed.networks.proxy.ipam.config[0].subnet, '192.0.2.0/24');
    assert.equal(changed.services.caddy.networks.proxy.ipv4_address, '192.0.2.10');
    assert.equal(changed.services.panel.networks.proxy.ipv4_address, '192.0.2.20');
    assert.equal(changed.services.panel.environment.TRUSTED_PROXIES, '192.0.2.10');
    assert.deepEqual(ports(changed.services.panel), [local(3001)]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
