import { isIP } from 'node:net';
import 'dotenv/config';
import { weakJwtSecretReason } from './jwt-secret.js';

function required(key) {
  const value = process.env[key];
  if (!value) throw new Error(`Missing required environment variable ${key} (see example.env)`);
  return value;
}

function signingSecret() {
  const value = required('JWT_SECRET');
  const weak = weakJwtSecretReason(value);
  if (weak) {
    throw new Error(`JWT_SECRET is too weak (${weak}). Set a long random value, e.g. run: `
      + 'openssl rand -base64 48 (the panel never generates or replaces it for you). '
      + 'Changing it signs everyone out and makes stored two-factor and SMTP secrets unreadable; '
      + 'set them up again afterwards.');
  }
  return value;
}

// Plain http:// and disabled certificate verification are only for local
// development and tests. Native installs have no NODE_ENV, so the default is
// fail closed: production-like HTTPS with a verified certificate.
const pveAllowInsecure = process.env.PVE_ALLOW_INSECURE === 'true';
const pveDevMode = pveAllowInsecure && ['development', 'test'].includes(String(process.env.NODE_ENV ?? '').toLowerCase());
if (pveAllowInsecure && !pveDevMode) {
  throw new Error('PVE_ALLOW_INSECURE=true is only allowed when NODE_ENV is development or test');
}
if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0' && !pveDevMode) {
  throw new Error('NODE_TLS_REJECT_UNAUTHORIZED=0 is not allowed outside explicit development/test mode');
}

function pveUrl(raw) {
  let url;
  try {
    url = new URL(String(raw).trim().replace(/\/+$/, ''));
  } catch {
    throw new Error('PVE_URL must be a valid URL like https://pve.example.com:8006');
  }
  if (url.protocol !== 'https:' && !(pveDevMode && url.protocol === 'http:')) {
    throw new Error('PVE_URL must use https://; plain http:// is only allowed in development/test mode with NODE_ENV and PVE_ALLOW_INSECURE=true');
  }
  if (url.username || url.password) {
    throw new Error('PVE_URL must not contain a username or password; use PVE_TOKEN_ID and PVE_TOKEN_SECRET');
  }
  if ((url.pathname && url.pathname !== '/') || url.search || url.hash) {
    throw new Error('PVE_URL must be only the Proxmox base address (scheme, host and port), without a path, query or fragment');
  }
  return `${url.protocol}//${url.host}`;
}

const pveVerifyTls = String(process.env.PVE_VERIFY_TLS ?? '').trim().toLowerCase() !== 'false';
if (!pveVerifyTls && !pveDevMode) {
  throw new Error('PVE_VERIFY_TLS=false is only allowed in development/test mode with NODE_ENV and PVE_ALLOW_INSECURE=true');
}

/**
 * Comma-separated IP addresses / CIDRs of reverse proxies whose forwarding
 * headers may be trusted. Empty means trust no forwarding headers.
 */
export function parseTrustedProxies(raw, name = 'TRUSTED_PROXIES') {
  const values = String(raw ?? '').split(',').map((v) => v.trim()).filter(Boolean);
  const out = [];
  for (const value of values) {
    const parts = value.split('/');
    if (parts.length > 2) throw new Error(`${name}: "${value}" is not an IP address or CIDR`);
    const [address, prefixText] = parts;
    const family = isIP(address);
    if (!family) throw new Error(`${name}: "${value}" is not an IP address or CIDR`);
    if (prefixText !== undefined) {
      const max = family === 4 ? 32 : 128;
      if (!/^\d{1,3}$/.test(prefixText) || Number(prefixText) < 1 || Number(prefixText) > max) {
        throw new Error(`${name}: "${value}" must use a prefix from /1 to /${max} (not /0, which trusts every address)`);
      }
    }
    if (!out.includes(value)) out.push(value);
  }
  return out;
}

/** Fastify's trustProxy option: an explicit list, or false to trust nobody. */
export function trustProxySetting(trustedProxies) {
  return trustedProxies.length ? trustedProxies : false;
}

export const config = {
  // Product name shown in both interfaces (sign-in, sidebar, page titles)
  brand: {
    name: (process.env.PANEL_NAME || 'PVE Panel').trim().slice(0, 40),
    // Optional own icon files (os-windows.svg, os-linux.png, …); see the documentation: https://sebastianflint.github.io/pve-panel
    dir: process.env.BRANDING_DIR || null,
  },
  // Customer panel
  port: Number(process.env.PORT || 3000),
  // Customer interface: local-only by default; Docker overrides it to 0.0.0.0
  // inside the container. Expose a private/LAN interface only behind a trusted
  // reverse proxy or firewall.
  host: process.env.HOST || '127.0.0.1',
  // Admin interface: separate server, local-only by default
  adminPort: Number(process.env.ADMIN_PORT || 3001),
  adminHost: process.env.ADMIN_HOST || '127.0.0.1',
  // Explicit reverse proxy addresses for forwarded client IP and scheme. Empty
  // means direct clients cannot change either; admin has its own list.
  trustedProxies: parseTrustedProxies(process.env.TRUSTED_PROXIES, 'TRUSTED_PROXIES'),
  adminTrustedProxies: parseTrustedProxies(process.env.ADMIN_TRUSTED_PROXIES, 'ADMIN_TRUSTED_PROXIES'),
  jwtSecret: signingSecret(),
  cookieSecure: process.env.COOKIE_SECURE !== 'false',
  dbPath: process.env.DB_PATH || './data/panel.db',
  pve: {
    // Must be https:// with a verified certificate outside explicit dev/test mode.
    url: pveUrl(required('PVE_URL')),
    tokenId: required('PVE_TOKEN_ID'),
    tokenSecret: required('PVE_TOKEN_SECRET'),
    verifyTls: pveVerifyTls,
    caFile: process.env.PVE_CA_FILE || null,
    // Pool that customer servers (including newly created ones) belong to
    pool: process.env.PVE_POOL || 'customers',
  },
  // Private network per customer (Proxmox SDN simple zone with SNAT + DHCP)
  network: {
    enabled: process.env.CUSTOMER_NETWORKS === 'true',
    trustExternal: process.env.TRUST_EXTERNAL_NETWORKS === 'true',
    trustAssigned: process.env.TRUST_ASSIGNED_NETWORKS === 'true',
    zone: process.env.SDN_ZONE || 'panel',
    prefix: process.env.CUSTOMER_NET_PREFIX || '10.100', // customers get <prefix>.<n>.0/24
    dns: process.env.CUSTOMER_NET_DNS || '1.1.1.1',
    // Destinations customer servers may NOT reach (your LAN, management and other
    // internal networks). The public internet stays reachable.
    blockedNets: (process.env.CUSTOMER_BLOCKED_NETS
      || '10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,100.64.0.0/10,169.254.0.0/16')
      .split(',').map((c) => c.trim()).filter(Boolean),
  },
  // Central WireGuard gateway for customer VPN access
  vpn: {
    enabled: process.env.VPN_ENABLED === 'true',
    gatewayVmid: Number(process.env.VPN_GATEWAY_VMID || 0),
    endpoint: process.env.VPN_ENDPOINT || '',                // public host:port customers connect to
    prefix: process.env.VPN_NET_PREFIX || '10.101',          // customer N's devices: <prefix>.N.0/24
    maxDevices: Number(process.env.VPN_MAX_DEVICES || 10),   // per customer
  },
  // Sign-in methods. OIDC: Authorization Code flow + PKCE (S256), state, nonce,
  // PAR when the provider supports it; tokens validated by openid-client.
  auth: {
    password: {
      customer: process.env.PASSWORD_LOGIN_CUSTOMER !== 'false',
      admin: process.env.PASSWORD_LOGIN_ADMIN !== 'false',
    },
  },
  oidc: {
    enabled: process.env.OIDC_ENABLED === 'true',
    issuer: (process.env.OIDC_ISSUER || '').trim(),
    clientId: (process.env.OIDC_CLIENT_ID || '').trim(),
    clientSecret: process.env.OIDC_CLIENT_SECRET || '',
    portals: (process.env.OIDC_PORTALS || 'customer,admin').split(',').map((p) => p.trim()).filter(Boolean),
    label: (process.env.OIDC_BUTTON_LABEL || 'Sign in with single sign-on').trim().slice(0, 60),
    scopes: (process.env.OIDC_SCOPES || 'openid email profile').trim(),
    publicUrl: {
      customer: (process.env.PANEL_PUBLIC_URL || '').replace(/\/+$/, ''),
      admin: (process.env.ADMIN_PUBLIC_URL || '').replace(/\/+$/, ''),
    },
    allowedDomains: (process.env.OIDC_ALLOWED_DOMAINS || '').split(',').map((d) => d.trim().toLowerCase()).filter(Boolean),
    requireVerifiedEmail: process.env.OIDC_REQUIRE_VERIFIED_EMAIL !== 'false',
    autoCreate: process.env.OIDC_AUTO_CREATE === 'true',
    trustIdpMfa: process.env.OIDC_TRUST_IDP_MFA !== 'false',
    par: (process.env.OIDC_USE_PAR || 'auto').toLowerCase(),     // auto | always | never
    allowInsecureHttp: process.env.OIDC_ALLOW_INSECURE_HTTP === 'true', // testing only
  },
  // Passkeys (WebAuthn): sign-in with fingerprint, face, device PIN or security key
  passkeys: {
    enabled: process.env.PASSKEYS_ENABLED !== 'false',
  },
  // Show the panel version to signed-in customers (sidebar + Account page)
  showVersionToCustomers: process.env.SHOW_VERSION_TO_CUSTOMERS !== 'false',
  // MCP (Model Context Protocol) access for customers. Off by default: an
  // operator has to opt in, and tokens are bounded in lifetime.
  mcp: (() => {
    const raw = Number(process.env.MCP_TOKEN_TTL_DAYS || 30);
    const tokenTtlDays = Number.isFinite(raw) ? Math.min(90, Math.max(1, Math.floor(raw))) : 30;
    return {
      enabled: process.env.MCP_ENABLED === 'true',
      tokenTtlDays,
      maxBatch: 20,
    };
  })(),
  // Customers can connect servers to their own Tailscale account (guest agent)
  tailscale: {
    enabled: process.env.TAILSCALE_ENABLED === 'true',
  },
  // Files dropped on a server's page are copied into it (guest agent)
  uploads: {
    maxMb: Number(process.env.UPLOAD_MAX_MB || 1024),        // per file; 0 = off
  },
  windows: {
    // How long Windows may sit at its setup (OOBE) screens before creation fails
    oobeTimeoutMs: Number(process.env.WINDOWS_OOBE_TIMEOUT_MINUTES || 15) * 60_000,
  },
  limits: {
    maxSnapshots: Number(process.env.MAX_SNAPSHOTS || 3),
  },
};

if (!/^[a-z][a-z0-9]{0,7}$/.test(config.network.zone)) {
  throw new Error('SDN_ZONE must be 1-8 lowercase letters/digits, starting with a letter');
}
if (!/^\d{1,3}\.\d{1,3}$/.test(config.network.prefix) || isIP(`${config.network.prefix}.0.0`) !== 4) {
  throw new Error('CUSTOMER_NET_PREFIX must look like 10.100 (the first two octets)');
}

if (isIP(config.network.dns) !== 4) throw new Error('CUSTOMER_NET_DNS must be an IPv4 address');
if (!/^\d{1,3}\.\d{1,3}$/.test(config.vpn.prefix) || isIP(`${config.vpn.prefix}.0.0`) !== 4) {
  throw new Error('VPN_NET_PREFIX must look like 10.101');
}

if (config.vpn.enabled) {
  if (!config.network.enabled) throw new Error('VPN_ENABLED needs CUSTOMER_NETWORKS=true');
  if (!config.vpn.gatewayVmid) throw new Error('VPN_ENABLED needs VPN_GATEWAY_VMID (the VMID of the gateway VM)');
  if (!/^[^\s:]+:\d+$/.test(config.vpn.endpoint)) throw new Error('VPN_ENDPOINT must look like vpn.example.com:51820');
}

if (!(config.uploads.maxMb >= 0)) throw new Error('UPLOAD_MAX_MB must be a number of megabytes, e.g. 1024 (0 = off)');

for (const cidr of config.network.blockedNets) {
  const [address, bits, extra] = cidr.split('/');
  if (extra !== undefined || isIP(address) !== 4 || !/^\d{1,2}$/.test(bits ?? '') || Number(bits) > 32) {
    throw new Error(`CUSTOMER_BLOCKED_NETS: "${cidr}" is not an IPv4 CIDR like 192.168.0.0/16`);
  }
}

if (config.oidc.enabled) {
  const o = config.oidc;
  if (!o.issuer || !o.clientId) throw new Error('OIDC_ENABLED needs OIDC_ISSUER and OIDC_CLIENT_ID');
  if (!/^https:\/\//.test(o.issuer) && !o.allowInsecureHttp) throw new Error('OIDC_ISSUER must use https://');
  for (const portal of o.portals) {
    if (!['customer', 'admin'].includes(portal)) throw new Error(`OIDC_PORTALS: unknown portal "${portal}" (use customer, admin)`);
    if (!o.publicUrl[portal]) {
      throw new Error(`OIDC for the ${portal} portal needs ${portal === 'admin' ? 'ADMIN_PUBLIC_URL' : 'PANEL_PUBLIC_URL'} `
        + '(the address your browser uses, e.g. https://panel.example.com), to build the callback URL');
    }
  }
  if (!['auto', 'always', 'never'].includes(o.par)) throw new Error('OIDC_USE_PAR must be auto, always or never');
}
for (const portal of ['customer', 'admin']) {
  const oidcHere = config.oidc.enabled && config.oidc.portals.includes(portal);
  if (!config.auth.password[portal] && !oidcHere) {
    throw new Error(`Password sign-in is off for the ${portal} portal and OIDC isn't enabled there: nobody could sign in`);
  }
}
