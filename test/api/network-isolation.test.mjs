// Safe lifecycle checks against the simulated Proxmox API only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startStack, waitFor } from '../support/stack.mjs';

const spec = { hostname: 'network-test', templateId: 9000, cores: 1, memoryMb: 1024, diskGb: 8,
  username: 'operator', password: 'a-long-test-password' };

test('all cloned devices receive matching filters and a safe ordered firewall', { timeout: 90_000 }, async () => {
  const stack = await startStack({ env: { SETUP_CHECK_HOURS: '0' } });
  try {
    await stack.offerTemplates();
    const user = await stack.customerWith('network@example.com', { limits: {} });
    stack.mock.vms.get(9000).cfg.net1 = 'virtio=BC:24:11:00:00:02,bridge=vmbr0';
    const r = await user.post('/api/vms', spec);
    assert.equal(r.status, 202, r.text);
    const id = r.json.vmid;
    const result = await stack.serverSettled(user, id);
    assert.equal(result.state, 'ready', result.error);
    const vm = stack.mock.vms.get(id);
    for (const nic of ['net0', 'net1']) {
      assert.match(vm.cfg[nic], /bridge=cu0001,firewall=1/);
      assert.deepEqual(vm.fwSets[`ipfilter-${nic}`].map((e) => e.cidr).sort(), ['0.0.0.0', '10.100.1.0/24']);
    }
    assert.equal(Number(vm.cfg.onboot), 0);
    assert.equal(Number(vm.fwOptions.ndp), 0);
    assert.equal(Number(vm.fwOptions.dhcp), 0);
    assert.deepEqual(vm.fwRules.slice(0, 2).map((x) => [x.type, x.action, x.source ?? x.dest]),
      [['in', 'DROP', '::/0'], ['out', 'DROP', '::/0']]);
    assert.ok(vm.fwRules.some((r) => r.type === 'out' && r.action === 'DROP' && r.dest === '10.100.0.0/16'));
    assert.ok(vm.fwRules.some((r) => r.type === 'out' && r.action === 'DROP' && r.dest === '10.101.0.0/16'));

    const snap = await user.post(`/api/vms/${id}/snapshots`, { name: 'safe_snapshot', includeRam: true });
    assert.equal(snap.status, 200, snap.text);
    await waitFor(async () => (await user.get(`/api/vms/${id}/snapshots`)).json?.some((s) => s.name === 'safe_snapshot'), { what: 'snapshot' });
    const rolled = await user.post(`/api/vms/${id}/snapshots/safe_snapshot/rollback`);
    assert.equal(rolled.status, 200, rolled.text);
    await waitFor(async () => (await user.get(`/api/tasks/${encodeURIComponent(rolled.json.task)}`)).json?.done, { what: 'rollback' });
    await user.post(`/api/vms/${id}/power/stop`);
    await waitFor(async () => (await user.get(`/api/vms/${id}`)).json?.status === 'stopped', { what: 'stopped' });
    stack.mock.cluster.firewallService['active-state'] = 'inactive';
    assert.equal((await user.post(`/api/vms/${id}/power/start`)).status, 409);
    assert.equal(vm.status, 'stopped');
    stack.mock.cluster.firewallService['active-state'] = 'active';
    assert.equal((await user.post(`/api/vms/${id}/power/start`)).status, 200);
  } finally { await stack.stop(); }
});

test('disabled networks and assigned servers require explicit provider trust', { timeout: 60_000 }, async () => {
  const stack = await startStack({ env: { CUSTOMER_NETWORKS: 'false', VPN_ENABLED: 'false', TRUST_ASSIGNED_NETWORKS: 'false', SETUP_CHECK_HOURS: '0' } });
  try {
    await stack.offerTemplates();
    const user = await stack.customerWith('external@example.com', { limits: {} });
    const admin = await stack.adminSession();
    const blocked = async () => (await admin.post('/api/admin/setup-check/run')).json.result.checks.find((c) => c.id === 'srv:blocked');
    assert.equal(await blocked(), undefined, 'nothing to report before a server is assigned');
    assert.equal((await admin.put('/api/admin/vms/101', { userId: user.userId })).status, 200);
    const created = await user.post('/api/vms', spec);
    assert.equal(created.status, 409, created.text);
    const started = await user.post('/api/vms/101/power/start');
    assert.equal(started.status, 409, started.text);
    assert.equal(stack.mock.vms.get(101).status, 'stopped');
    // A running server: neither its console nor uploads give control over it
    assert.equal((await admin.put('/api/admin/vms/102', { userId: user.userId })).status, 200);
    for (const r of [await user.post('/api/vms/102/console'), await user.get('/api/vms/102/uploads')]) {
      assert.equal(r.status, 409, r.text);
      assert.match(r.json.error, /^Network isolation.*the setup check shows them how\.$/);
    }
    // The administrator learns why, and which setting changes it
    const check = await blocked();
    assert.equal(check.status, 'error');
    assert.match(check.title, /^2 assigned servers are blocked$/);
    assert.match(check.detail, /101 .*external@example\.com; 102 .*upload files/);
    assert.deepEqual(check.fix.commands, ['TRUST_ASSIGNED_NETWORKS=true']);
  } finally { await stack.stop(); }
});
