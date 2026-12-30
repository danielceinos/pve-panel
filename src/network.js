// Private network per customer on a single Proxmox node.
//
//   customer 1 ──▶ VNet cu0001  10.100.1.0/24  gw .1  DHCP .100-.250 ─┐
//   customer 2 ──▶ VNet cu0002  10.100.2.0/24  gw .1  DHCP .100-.250 ─┼─ SNAT ─▶ internet
//   ...                                                                ┘
//
// All VNets live in one SDN "simple" zone. The host routes between them, so
// isolation comes from the Proxmox VM firewall that the panel configures on
// every server it creates: traffic from other customer networks is dropped,
// and an IP filter pins each server to its own subnet (no spoofing).

import { db } from './db.js';
import { config } from './config.js';
import { pve, waitTask, serial, verifyGuestIdentity, guestPath, clusterGuests } from './pve.js';

const { zone, prefix, dns } = config.network;
const ALL_CUSTOMERS = `${prefix}.0.0/16`;

const byUser = db.prepare('SELECT * FROM networks WHERE user_id = ?');

function describe(row) {
  const base = `${prefix}.${row.idx}`;
  return {
    idx: row.idx,
    vpnSubnet: `${config.vpn.prefix}.${row.idx}.0/24`,
    vnet: row.vnet,
    subnet: `${base}.0/24`,
    gateway: `${base}.1`,
    dhcpRange: [`${base}.100`, `${base}.250`],
  };
}

/** The customer's network, or null if they don't have one yet. */
export function networkOf(userId) {
  if (!config.network.enabled) return null;
  const row = byUser.get(userId);
  return row ? describe(row) : null;
}

export function allNetworks() {
  return db.prepare(`
    SELECT n.*, u.email FROM networks n LEFT JOIN users u ON u.id = n.user_id ORDER BY n.idx
  `).all().map((row) => ({ ...describe(row), email: row.email ?? null, userId: row.user_id }));
}

async function ensureZone() {
  const zones = await pve.get('/cluster/sdn/zones');
  if (zones.some((z) => z.zone === zone)) return;
  await pve.post('/cluster/sdn/zones', { zone, type: 'simple', ipam: 'pve', dhcp: 'dnsmasq' });
}

/**
 * Returns the customer's network, creating the VNet + subnet and applying the
 * SDN configuration the first time. Safe to retry after a partial failure.
 */
export async function ensureNetwork(userId) {
  const existing = byUser.get(userId);
  if (existing) return describe(existing);

  // SDN changes are applied cluster-wide in one go; never run two at once.
  return serial(async () => {
    const again = byUser.get(userId);
    if (again) return describe(again);

    await ensureZone();

    const used = new Set(db.prepare('SELECT idx FROM networks').all().map((r) => r.idx));
    let idx = 1;
    while (used.has(idx)) idx += 1;
    if (idx > 254) throw new Error('All customer networks are in use. Ask your provider to free one up.');

    const net = describe({ vnet: `cu${String(idx).padStart(4, '0')}`, idx });

    const vnets = await pve.get('/cluster/sdn/vnets');
    if (!vnets.some((v) => v.vnet === net.vnet)) {
      await pve.post('/cluster/sdn/vnets', { vnet: net.vnet, zone, alias: vnetAlias(userId) });
    }
    const subnets = await pve.get(`/cluster/sdn/vnets/${net.vnet}/subnets`);
    if (!subnets.some((sn) => sn.cidr === net.subnet || String(sn.subnet ?? '').endsWith(net.subnet.replace('/', '-')))) {
      await pve.post(`/cluster/sdn/vnets/${net.vnet}/subnets`, {
        subnet: net.subnet,
        type: 'subnet',
        gateway: net.gateway,
        snat: 1,
        'dhcp-range': `start-address=${net.dhcpRange[0]},end-address=${net.dhcpRange[1]}`,
        'dhcp-dns-server': dns,
      });
    }

    // Apply pending SDN changes (creates the bridge, gateway, NAT and DHCP).
    await waitTask(null, await pve.put('/cluster/sdn'));

    db.prepare('INSERT INTO networks (vnet, user_id, idx) VALUES (?, ?, ?)').run(net.vnet, userId, idx);
    return net;
  });
}

/**
 * VNet alias shown in Proxmox: the customer's user name, e.g. "lena (example.com)"
 * for lena@example.com. Only letters, digits, space and . _ - ( ) are used, which
 * Proxmox accepts in an alias.
 */
export function vnetAlias(userId) {
  const email = db.prepare('SELECT email FROM users WHERE id = ?').get(userId)?.email ?? '';
  const [local, domain] = email.split('@');
  const clean = (t) => (t ?? '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  const alias = domain ? `${clean(local)} (${clean(domain)})` : clean(local);
  return (alias || `customer ${userId}`).slice(0, 200);
}

/** "virtio=BC:24:..,bridge=vmbr0,firewall=1" -> "virtio" (keeps e1000 etc. for Windows) */
export function nicModel(net0) {
  return /^([a-z0-9]+)(=|,|$)/i.exec(net0 ?? '')?.[1] ?? 'virtio';
}

// The panel owns the firewall of customer-created guests. Do not rely on
// comments: compare ordered rules and exact ipset contents before every start.
function isolationError(message, hint = '') {
  const err = new Error(`Network isolation: ${message}. Contact your provider${hint}.`);
  err.statusCode = 409;
  err.expose = true;
  return err;
}

export function requireNetworkMode(row = null) {
  if (row && !row.created_by_customer) {
    if (!config.network.trustAssigned) {
      throw isolationError("your provider hasn't confirmed that this server's network is isolated", ': the setup check shows them how');
    }
    return false;
  }
  if (!config.network.enabled) {
    if (!config.network.trustExternal) throw isolationError('customer networks are disabled');
    return false;
  }
  return true;
}

/** All present devices must be on the intended VNet, with firewall enabled. */
export function networkDevices(cfg, net, type) {
  const devices = Object.entries(cfg).filter(([key]) => /^net\d+$/.test(key));
  if (!devices.length) throw isolationError('no network device is configured');
  if (Number(cfg.onboot ?? 0) !== 0) throw isolationError('automatic host boot is enabled');
  for (const [key, value] of devices) {
    const parts = String(value).split(',');
    const values = (name) => parts.filter((p) => p.startsWith(`${name}=`)).map((p) => p.slice(name.length + 1));
    if (values('bridge').length !== 1 || values('bridge')[0] !== net.vnet
      || values('firewall').length !== 1 || values('firewall')[0] !== '1'
      || values('tag').length || values('trunks').length) {
      throw isolationError(`${key} is not protected on ${net.vnet}`);
    }
    // Proxmox adds configured LXC addresses to the IP filter implicitly.
    if (type === 'lxc' && (values('ip').some((v) => v !== 'dhcp')
      || values('ip6').some((v) => v !== 'manual'))) {
      throw isolationError(`${key} has unsupported container IP settings`);
    }
  }
  return devices.map(([key]) => key);
}

export async function assertFirewallActive(path) {
  const node = /^\/nodes\/([^/]+)\//.exec(path)?.[1];
  if (!node) throw isolationError('server node is unknown');
  let dc, host, service;
  try {
    [dc, host] = await Promise.all([pve.get('/cluster/firewall/options'), pve.get(`/nodes/${node}/firewall/options`)]);
    const name = Number(host?.nftables) === 1 ? 'proxmox-firewall' : 'pve-firewall';
    service = await pve.get(`/nodes/${node}/services/${name}/state`);
  } catch {
    throw isolationError('the datacenter or host firewall cannot be checked');
  }
  if (Number(dc?.enable) !== 1 || Number(dc?.ebtables ?? 1) !== 1
    || Number(host?.enable ?? 1) !== 1 || service?.['active-state'] !== 'active' || service?.state !== 'running') {
    throw isolationError('the datacenter or host firewall is not active');
  }
}

function inAny(ip, cidrs) {
  const n = (a) => a.split('.').reduce((acc, o) => ((acc << 8) + Number(o)) >>> 0, 0);
  return cidrs.some((c) => {
    const [base, bits] = c.split('/');
    const mask = Number(bits) === 0 ? 0 : (~0 << (32 - Number(bits))) >>> 0;
    return ((n(ip) & mask) >>> 0) === ((n(base) & mask) >>> 0);
  });
}

function isolationRules(net) {
  const rule = (type, action, field, value, comment, extra = {}) => ({
    type, action, [field]: value, enable: 1, comment, ...extra,
  });
  const blocked = [...new Set([ALL_CUSTOMERS, `${config.vpn.prefix}.0.0/16`, ...config.network.blockedNets])];
  return [
    rule('in', 'DROP', 'source', '::/0', 'panel: block IPv6 in'),
    rule('out', 'DROP', 'dest', '::/0', 'panel: block IPv6 out'),
    rule('out', 'ACCEPT', 'source', '0.0.0.0/32', 'panel: allow DHCP', { proto: 'udp', sport: '68', dport: '67', dest: '255.255.255.255/32' }),
    rule('out', 'DROP', 'source', '0.0.0.0/32', 'panel: block unspecified IPv4'),
    rule('in', 'ACCEPT', 'source', net.subnet, 'panel: allow own network'),
    rule('in', 'ACCEPT', 'source', net.vpnSubnet, 'panel: allow own VPN devices'),
    rule('in', 'DROP', 'source', ALL_CUSTOMERS, 'panel: block other customer networks'),
    rule('in', 'DROP', 'source', `${config.vpn.prefix}.0.0/16`, "panel: block other customers' VPN devices"),
    rule('out', 'ACCEPT', 'dest', net.subnet, 'panel: egress allow own network'),
    rule('out', 'ACCEPT', 'dest', net.vpnSubnet, 'panel: egress allow own VPN devices'),
    ...(inAny(dns, blocked) && !inAny(dns, [ALL_CUSTOMERS, `${config.vpn.prefix}.0.0/16`]) ? ['udp', 'tcp'].map((proto) =>
      rule('out', 'ACCEPT', 'dest', `${dns}/32`, `panel: egress allow DNS (${proto})`, { proto, dport: '53' })) : []),
    ...blocked.map((cidr) => rule('out', 'DROP', 'dest', cidr, `panel: egress block ${cidr}`)),
  ];
}

function ruleMatches(actual, expected) {
  if (!actual || actual.errors) return false;
  for (const [key, value] of Object.entries(expected)) {
    if (String(actual[key] ?? '') !== String(value)) return false;
  }
  // Extra match conditions or group rules would narrow or replace a guard.
  const version = (expected.source ?? expected.dest).includes(':') ? 6 : 4;
  if (actual.ipversion !== undefined && Number(actual.ipversion) !== version) return false;
  return !['iface', 'macro', 'sport', 'icmp-type', 'log', 'rate', 'source', 'dest', 'proto', 'dport']
    .some((key) => expected[key] === undefined && actual[key] !== undefined && actual[key] !== '');
}

/** Read-only check, also used with the saved configuration before rollback. */
export async function verifyIsolation(path, net, savedConfig = null) {
  const [, vnets, subnets] = await Promise.all([
    assertFirewallActive(path),
    pve.get('/cluster/sdn/vnets', { running: 1 }),
    pve.get(`/cluster/sdn/vnets/${net.vnet}/subnets`, { running: 1 }),
  ]);
  const subnet = Array.isArray(subnets) && subnets.length === 1 ? subnets[0] : null;
  if (!Array.isArray(vnets) || !vnets.some((item) => item.vnet === net.vnet && item.zone === zone)
      || !subnet || (subnet.cidr !== net.subnet && subnet.subnet !== `${zone}-${net.subnet.replace('/', '-')}`)) {
    throw isolationError('the running private network does not match its assignment');
  }
  const type = path.includes('/lxc/') ? 'lxc' : 'qemu';
  if (savedConfig !== null && (!savedConfig || typeof savedConfig !== 'object' || Array.isArray(savedConfig))) {
    throw isolationError('saved network configuration is unavailable');
  }
  const [cfg, current, opts, rules] = await Promise.all([
    savedConfig !== null ? Promise.resolve(savedConfig) : pve.get(`${path}/config`),
    savedConfig !== null ? Promise.resolve(savedConfig) : pve.get(`${path}/config`, { current: 1 }),
    pve.get(`${path}/firewall/options`), pve.get(`${path}/firewall/rules`),
  ]);
  const devices = [...new Set([...networkDevices(cfg, net, type), ...networkDevices(current, net, type)])];
  if (Number(opts?.enable) !== 1 || Number(opts?.ipfilter) !== 1 || Number(opts?.macfilter) !== 1
    || Number(opts?.dhcp ?? 0) !== 0 || Number(opts?.ndp ?? 1) !== 0 || Number(opts?.radv ?? 0) !== 0
    || opts?.policy_in !== 'ACCEPT' || opts?.policy_out !== 'ACCEPT') throw isolationError('VM firewall options are not safe');
  const expected = isolationRules(net);
  if (!Array.isArray(rules) || !expected.every((r, i) => ruleMatches(rules[i], r))) throw isolationError('firewall rules are not safe');
  for (const device of devices) {
    const entries = await pve.get(`${path}/firewall/ipset/ipfilter-${device}`);
    if (!Array.isArray(entries) || entries.length !== 2
      || ![net.subnet, '0.0.0.0'].every((cidr) => entries.some((e) => e.cidr === cidr && Number(e.nomatch ?? 0) === 0))) throw isolationError(`IP filter for ${device} is not safe`);
  }
}

/** Rebuild on a stopped guest only. A partial failure must never be started. */
export async function ensureIsolation(path, net) {
  await assertFirewallActive(path);
  const status = await pve.get(`${path}/status/current`);
  if (status?.status !== 'stopped') throw isolationError('server must be stopped before changing its firewall');
  const devices = networkDevices(await pve.get(`${path}/config`), net, path.includes('/lxc/') ? 'lxc' : 'qemu');
  await pve.put(`${path}/firewall/options`, { enable: 1, ipfilter: 1, macfilter: 1, dhcp: 0, ndp: 0, radv: 0, policy_in: 'ACCEPT', policy_out: 'ACCEPT' });
  const sets = await pve.get(`${path}/firewall/ipset`);
  for (const device of devices) {
    const name = `ipfilter-${device}`;
    if (sets.some((s) => s.name === name)) await pve.del(`${path}/firewall/ipset/${name}`, { force: 1 });
    await pve.post(`${path}/firewall/ipset`, { name, comment: 'Managed by the panel' });
    await pve.post(`${path}/firewall/ipset/${name}`, { cidr: net.subnet });
    // DHCP starts with source 0.0.0.0; the rules above restrict its use.
    await pve.post(`${path}/firewall/ipset/${name}`, { cidr: '0.0.0.0' });
  }
  const rules = await pve.get(`${path}/firewall/rules`);
  for (let i = rules.length - 1; i >= 0; i -= 1) await pve.del(`${path}/firewall/rules/${i}`);
  // Proxmox inserts every new rule at the top.
  for (const rule of isolationRules(net).reverse()) await pve.post(`${path}/firewall/rules`, rule);
  await verifyIsolation(path, net);
}

export const isolateGuest = ensureIsolation;

export async function checkNoForeignNetwork(path, userId, savedConfig = null) {
  const foreign = new Set(db.prepare('SELECT vnet FROM networks WHERE user_id IS NOT ?').all(userId).map((row) => row.vnet));
  if (!foreign.size) return;
  const configs = savedConfig ? [savedConfig] : await Promise.all([
    pve.get(`${path}/config`, { current: 1 }), pve.get(`${path}/config`),
  ]);
  if (configs.some((cfg) => Object.entries(cfg).some(([key, value]) => /^net\d+$/.test(key)
      && foreign.has(/(?:^|,)bridge=([^,]+)/.exec(String(value))?.[1])))) {
    throw isolationError('an interface belongs to a different customer’s network');
  }
}

/** Validate an assigned or customer-created guest before it can start. */
export async function checkGuestNetwork(path, row, savedConfig = null) {
  if (!requireNetworkMode(row)) {
    await checkNoForeignNetwork(path, row.user_id, savedConfig);
    return;
  }
  const net = networkOf(row.user_id);
  if (!net) throw isolationError('the customer has no private network');
  await verifyIsolation(path, net, savedConfig);
}

export async function checkCustomerIsolation(log) {
  if (!config.network.enabled) return;
  const rows = db.prepare(`SELECT v.* FROM vms v WHERE v.created_by_customer = 1 AND v.state = 'ready'`).all();
  for (const row of rows) {
    try {
      const guest = await verifyGuestIdentity(row);
      await checkGuestNetwork(guestPath(guest), row);
    } catch (err) {
      log.warn(`Isolation check for VM ${row.vmid} failed: ${err.message}`);
    }
  }
}

// ---- Removing a network and keeping aliases current ---------------------------

/**
 * Deletes a customer's VNet (subnets first), applies SDN, and frees the /24.
 * Run after their servers are gone: Proxmox refuses to remove a VNet in use.
 */
/**
 * VMs whose network cards are connected to this VNet (any netN), e.g. a server
 * reassigned to someone else that still sits in the customer's network.
 */
export async function guestsUsingVnet(vnet) {
  const guests = [...(await clusterGuests(true)).values()].filter((g) => !g.template);
  const using = [];
  for (const g of guests) {
    try {
      const cfg = await pve.get(`${guestPath(g)}/config`);
      const hit = Object.entries(cfg).some(([k, v]) => /^net\d+$/.test(k)
        && new RegExp(`(^|,)bridge=${vnet}(,|$)`).test(String(v)));
      if (hit) using.push({ vmid: Number(g.vmid), name: g.name ?? '' });
    } catch {
      // not readable with the panel's rights: Proxmox's own check still applies
    }
  }
  return using;
}

export async function removeNetwork(userId) {
  const row = byUser.get(userId);
  if (!row) return false;
  return serial(async () => {
    const vnets = await pve.get('/cluster/sdn/vnets');
    if (vnets.some((v) => v.vnet === row.vnet)) {
      // Check first, so nothing is half-removed when a VM still uses the network.
      const using = await guestsUsingVnet(row.vnet);
      if (using.length) {
        const list = using.map((g) => `${g.vmid}${g.name ? ` (${g.name})` : ''}`).join(', ');
        const e = new Error(`The private network ${row.vnet} is still used by ${list}. Move ${using.length > 1 ? 'these servers' : 'this server'} `
          + 'to another network or delete it, or delete the customer with "Keep the private network".');
        e.statusCode = 409;
        throw e;
      }
      const subnets = await pve.get(`/cluster/sdn/vnets/${row.vnet}/subnets`);
      for (const sn of subnets) {
        // Subnet ids look like "<zone>-10.100.1.0-24"
        const id = sn.subnet ?? sn.id ?? `${sn.zone ?? zone}-${String(sn.cidr).replace('/', '-')}`;
        await pve.del(`/cluster/sdn/vnets/${row.vnet}/subnets/${encodeURIComponent(id)}`);
      }
      try {
        await pve.del(`/cluster/sdn/vnets/${row.vnet}`);
      } catch (err) {
        const e = new Error(`The private network ${row.vnet} could not be removed: ${err.message}. `
          + 'Its subnet is already removed (not yet applied). Fix the cause in Proxmox, then retry to finish.');
        e.statusCode = err.statusCode;
        throw e;
      }
      await waitTask(null, await pve.put('/cluster/sdn'));
    }
    db.prepare('DELETE FROM networks WHERE vnet = ?').run(row.vnet);
    return true;
  });
}

/**
 * Gives every customer VNet the customer's name as alias (also VNets created
 * before aliases carried names). Applies SDN once if anything changed.
 */
export async function syncVnetAliases(log) {
  if (!config.network.enabled) return;
  const rows = db.prepare('SELECT * FROM networks WHERE user_id IS NOT NULL').all();
  if (!rows.length) return;
  const vnets = new Map((await pve.get('/cluster/sdn/vnets')).map((v) => [v.vnet, v]));
  let changed = 0;
  await serial(async () => {
    for (const row of rows) {
      const current = vnets.get(row.vnet);
      const alias = vnetAlias(row.user_id);
      if (!current || current.alias === alias) continue;
      await pve.put(`/cluster/sdn/vnets/${row.vnet}`, { alias });
      changed += 1;
    }
    if (changed) await waitTask(null, await pve.put('/cluster/sdn'));
  });
  if (changed) log.info(`VNet aliases updated for ${changed} customer network(s)`);
}
