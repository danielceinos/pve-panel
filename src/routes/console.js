import crypto from 'node:crypto';
import WebSocket from 'ws';
import { db, audit } from '../db.js';
import { pve, verifyGuestIdentity, guestPath, authHeader, tlsOptions, pveWebSocketUrl } from '../pve.js';

const ownedByUser = db.prepare('SELECT * FROM vms WHERE vmid = ? AND user_id = ?');

// One-time console sessions. A session is created by the POST route and
// consumed by the first websocket connection that presents its id.
const sessions = new Map();
const SESSION_TTL_MS = 30_000;
const MAX_BUFFERED_BYTES = 16 * 1024 * 1024;

setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) if (s.expires < now) sessions.delete(id);
}, 10_000).unref();

export default async function consoleRoutes(app) {
  // Step 1: ask Proxmox for a VNC ticket
  app.post('/api/vms/:vmid/console', {
    preHandler: app.authenticate,
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const vmid = Number(req.params.vmid);
    const row = Number.isInteger(vmid) ? ownedByUser.get(vmid, req.account.id) : null;
    if (!row) return reply.code(404).send({ error: 'Server not found' });
    if (row.state !== 'ready') return reply.code(409).send({ error: 'This server is not ready yet' });
    const guest = await verifyGuestIdentity(row);
    if (guest.status !== 'running') {
      return reply.code(409).send({ error: 'Start the server to open its console' });
    }

    const vnc = await pve.post(`${guestPath(guest)}/vncproxy`, { websocket: 1 });
    const id = crypto.randomBytes(24).toString('base64url');
    sessions.set(id, {
      userId: req.account.id,
      row,
      guest,
      port: vnc.port,
      ticket: vnc.ticket,
      expires: Date.now() + SESSION_TTL_MS,
    });
    audit(req, vmid, 'console_open');

    // noVNC uses the Proxmox ticket as the VNC password.
    return reply.header('Cache-Control', 'no-store').send({ session: id, password: vnc.ticket, name: guest.name });
  });

  // Step 2: browser websocket <-> Proxmox vncwebsocket
  app.get('/api/console/:session', {
    websocket: true,
    preHandler: app.authenticate,
  }, async (client, req) => {
    const s = sessions.get(req.params.session);
    sessions.delete(req.params.session);

    if (!s || s.userId !== req.account.id || s.expires < Date.now()) {
      client.close(4001, 'Console session expired');
      return;
    }

    let guest;
    try { guest = await verifyGuestIdentity(s.row); } catch { client.close(4001, 'Console session expired'); return; }
    if (client.readyState !== WebSocket.OPEN) return;
    if (guest.node !== s.guest.node) { client.close(4001, 'Console session expired'); return; }
    const upstreamUrl = pveWebSocketUrl(`${guestPath(guest)}/vncwebsocket`);
    upstreamUrl.searchParams.set('port', String(s.port));
    upstreamUrl.searchParams.set('vncticket', s.ticket);

    const upstream = new WebSocket(upstreamUrl, ['binary'], {
      headers: { Authorization: authHeader },
      ...tlsOptions,
      handshakeTimeout: 10_000,
      maxPayload: MAX_BUFFERED_BYTES,
      followRedirects: false,
    });

    // Keep at most one frame's worth of data while Proxmox connects or either
    // peer stops reading, so one console cannot consume the panel's memory.
    const queue = [];
    let queuedBytes = 0;
    const forward = (socket, data, isBinary) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (socket.bufferedAmount + data.length > MAX_BUFFERED_BYTES) {
        client.terminate();
        upstream.terminate();
      } else {
        socket.send(data, { binary: isBinary });
      }
    };
    client.on('message', (data, isBinary) => {
      if (upstream.readyState === WebSocket.OPEN) return forward(upstream, data, isBinary);
      if (upstream.readyState !== WebSocket.CONNECTING) return;
      // A fixed frame count also bounds storage for zero-byte messages.
      queuedBytes += data.length;
      if (queuedBytes > MAX_BUFFERED_BYTES || queue.length >= 64) {
        client.terminate();
        upstream.terminate();
        return;
      }
      queue.push([data, isBinary]);
    });

    upstream.on('open', () => {
      for (const [data, isBinary] of queue) forward(upstream, data, isBinary);
      queue.length = 0;
    });
    upstream.on('message', (data, isBinary) => forward(client, data, isBinary));

    const closeBoth = () => {
      queue.length = 0;
      if (client.readyState === WebSocket.OPEN) client.close();
      if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) {
        upstream.terminate();
      }
    };
    upstream.on('close', closeBoth);
    upstream.on('error', (err) => {
      req.log.warn({ err, vmid: s.guest.vmid }, 'console upstream error');
      closeBoth();
    });
    client.on('close', closeBoth);
    client.on('error', closeBoth);
  });
}
