// Cross-Device Drop signaling server.
//
// This server only INTRODUCES devices. It never sees file data.
// Devices behind a home router can't accept inbound connections (NAT blocks
// them), so every device connects OUT to this server first (rendezvous). The
// server relays the WebRTC setup messages (offer, answer, ICE candidates)
// between devices in the same group; after that, data flows peer-to-peer.
//
// It also serves the built frontend (client/dist), so one service = one HTTPS URL.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0'; // listen on every interface, not just loopback
const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../client/dist');

// Behind a hosting proxy (Render), the socket's address is the proxy's, and the
// real client IP is the first entry of X-Forwarded-For. Only trust that header
// when we know a proxy sets it, since a client could otherwise fake it.
const TRUST_PROXY = process.env.TRUST_PROXY === '1' || Boolean(process.env.RENDER);

const PING_INTERVAL_MS = 30_000;

// ---------------------------------------------------------------------------
// Static files (production build of the client)
// ---------------------------------------------------------------------------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
};

function serveStatic(req, res) {
  const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let filePath = path.join(DIST, urlPath);
  // Block "../" tricks that would escape the dist folder.
  if (filePath !== DIST && !filePath.startsWith(DIST + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(DIST, 'index.html'); // single-page app fallback
  }
  if (!fs.existsSync(filePath)) {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('Signaling server is running. Build the client (npm run build) or use the Vite dev server.');
    return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer(serveStatic);

// ---------------------------------------------------------------------------
// Grouping: which devices can see each other
// ---------------------------------------------------------------------------

function clientIp(req) {
  let ip = req.socket.remoteAddress || '';
  if (TRUST_PROXY && req.headers['x-forwarded-for']) {
    ip = req.headers['x-forwarded-for'].split(',')[0].trim();
  }
  // IPv4 clients on a dual-stack socket show up as "::ffff:1.2.3.4".
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  return ip;
}

function isPrivateOrLoopback(ip) {
  return (
    ip === '127.0.0.1' || ip === '::1' ||
    ip.startsWith('10.') ||
    ip.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip) || // 172.16.0.0/12
    /^f[cd]/i.test(ip) ||                      // IPv6 unique local fc00::/7
    /^fe80:/i.test(ip)                         // IPv6 link-local
  );
}

// Expand an IPv6 address and keep the first 64 bits (the network prefix).
function ipv6Prefix64(ip) {
  ip = ip.split('%')[0]; // drop zone id like "%eth0"
  const [head, tail = ''] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const zeros = Array(Math.max(0, 8 - h.length - t.length)).fill('0');
  const full = [...h, ...zeros, ...t];
  return full.slice(0, 4).map((x) => parseInt(x, 16).toString(16)).join(':') + '::/64';
}

function groupKey(ip) {
  // Reaching this server with a private address means the device is on the
  // same LAN as the server itself (local testing), so they all share a group.
  if (isPrivateOrLoopback(ip)) return 'lan';
  // IPv6: each device gets its own global address, but devices on one Wi-Fi
  // share the same /64 prefix (the "subnet" the router advertises).
  if (ip.includes(':')) return 'v6 ' + ipv6Prefix64(ip);
  // IPv4: everything behind one home router shares one public IP (NAT).
  return 'v4 ' + ip;
}

// ---------------------------------------------------------------------------
// WebSocket signaling
// ---------------------------------------------------------------------------

/** id -> { id, ws, group, name, deviceType, joined, alive } */
const clients = new Map();

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });

function send(ws, msg) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

function groupMembers(group) {
  return [...clients.values()].filter((c) => c.group === group && c.joined);
}

// Tell everyone in the group who else is there (each list excludes the receiver).
function broadcastPeers(group) {
  const members = groupMembers(group);
  for (const c of members) {
    const peers = members
      .filter((p) => p.id !== c.id)
      .map(({ id, name, deviceType }) => ({ id, name, deviceType }));
    send(c.ws, { type: 'peers', peers });
  }
}

function log(...args) {
  console.log(new Date().toISOString().slice(11, 19), ...args);
}

wss.on('connection', (ws, req) => {
  const ip = clientIp(req);
  const client = {
    id: randomUUID().slice(0, 8),
    ws,
    group: groupKey(ip),
    name: 'Unknown',
    deviceType: 'Device',
    joined: false,
    alive: true,
  };
  clients.set(client.id, client);
  log(`connect  ${client.id} ip=${ip} group="${client.group}"`);
  send(ws, { type: 'welcome', id: client.id });

  ws.on('pong', () => { client.alive = true; });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return; // ignore anything that isn't JSON
    }

    if (msg.type === 'hello') {
      client.deviceType = String(msg.deviceType || 'Device').slice(0, 20);
      client.key = typeof msg.key === 'string' ? msg.key.slice(0, 64) : null;
      // Same browser connecting again (another tab, the installed app, or a
      // reconnect after sleep): newest wins, so the device appears once.
      // Close code 4000 tells the old copy it was replaced, so it stops
      // auto-reconnecting (otherwise two tabs would keep kicking each other off).
      for (const old of groupMembers(client.group)) {
        if (old !== client && client.key && old.key === client.key) {
          log(`replace  ${old.id} -> ${client.id} (same browser connected again)`);
          clients.delete(old.id);
          old.ws.close(4000, 'replaced');
          setTimeout(() => old.ws.terminate(), 2000); // a dead socket may never finish closing
        }
      }
      client.name = uniqueName(client, String(msg.name || 'Device').slice(0, 40));
      client.joined = true;
      send(ws, { type: 'named', name: client.name }); // tell the device if we numbered it
      log(`hello    ${client.id} "${client.name} · ${client.deviceType}" (${groupMembers(client.group).length} in group)`);
      broadcastPeers(client.group);
    } else if (msg.type === 'signal') {
      const target = clients.get(msg.to);
      // Only relay inside the same group, so strangers can't reach your devices.
      if (!target || target.group !== client.group) return;
      log(`relay    ${client.id} -> ${target.id} ${msg.data?.type}`);
      send(target.ws, { type: 'signal', from: client.id, data: msg.data });
    } else if (msg.type === 'ping') {
      send(ws, { type: 'pong' }); // app-level heartbeat (see signaling.js)
    }
  });

  ws.on('close', () => {
    clients.delete(client.id);
    log(`leave    ${client.id}`);
    broadcastPeers(client.group);
  });
});

// Two devices of the same type both default to e.g. "iPad". Number the newer
// one ("iPad 2") so people can tell them apart.
function uniqueName(client, base) {
  const taken = new Set(
    groupMembers(client.group).filter((c) => c !== client && c.joined).map((c) => c.name),
  );
  let name = base;
  for (let n = 2; taken.has(name); n++) name = `${base} ${n}`;
  return name;
}

// Ping every client; drop any that didn't answer the previous ping. Without
// this, a phone that loses Wi-Fi stays in everyone's device list.
setInterval(() => {
  for (const c of clients.values()) {
    if (!c.alive) {
      c.ws.terminate();
      continue;
    }
    c.alive = false;
    c.ws.ping();
  }
}, PING_INTERVAL_MS);

server.listen(PORT, HOST, () => {
  log(`Cross-Device Drop server on http://${HOST}:${PORT} (trust proxy: ${TRUST_PROXY})`);
});
