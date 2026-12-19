/* Pigeon Life multiplayer server - HTTP health endpoint + WebSocket room.
 *
 * Run locally:   node index.js            (ws://127.0.0.1:2560)
 * Environment:
 *   PORT             port to listen on (hosts such as Render set this)
 *   HOST             interface to bind (default 0.0.0.0)
 *   ADMIN_TOKEN      secret key that unlocks admin commands (optional)
 *   ALLOWED_ORIGINS  comma separated browser origins (default: Surge site + local)
 *   DATA_DIR         folder for world.json (default: server/data)
 *   KV_REST_API_URL / KV_REST_API_TOKEN   optional Upstash-compatible store
 */

import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { Room } from './room.js';
import { WorldState } from './world.js';
import { createStore } from './store.js';
import { MAX_PLAYERS } from './rules.js';

const DEFAULT_ORIGINS = [
  'https://pigeonlife.surge.sh',
  'http://pigeonlife.surge.sh',
  'http://127.0.0.1:8123',
  'http://localhost:8123',
  'http://127.0.0.1:4173',
  'http://localhost:4173',
  'http://127.0.0.1:5173',
  'http://localhost:5173'
];

export async function createServer(env = process.env) {
  const startedAt = Date.now();
  const store = createStore(env);
  const world = new WorldState(store);
  await world.load();

  const origins = env.ALLOWED_ORIGINS
    ? env.ALLOWED_ORIGINS.split(',').map((value) => value.trim()).filter(Boolean)
    : DEFAULT_ORIGINS;
  const allowAllOrigins = origins.indexOf('*') >= 0;

  const room = new Room({
    world,
    adminToken: env.ADMIN_TOKEN || '',
    maxPlayers: MAX_PLAYERS,
    allowedOrigins: origins
  });

  /* simple per-IP connection rate limit: 30 new connections per minute */
  const ipWindows = new Map();
  function allowIp(ip) {
    const now = Date.now();
    const entry = ipWindows.get(ip);
    if (!entry || now - entry.start > 60000) {
      ipWindows.set(ip, { start: now, count: 1 });
      return true;
    }
    entry.count += 1;
    return entry.count <= 30;
  }
  const ipSweep = setInterval(() => {
    const now = Date.now();
    for (const [ip, entry] of ipWindows) {
      if (now - entry.start > 60000) ipWindows.delete(ip);
    }
  }, 60000);
  ipSweep.unref();

  const httpServer = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/health') {
      const info = room.stats();
      const body = JSON.stringify({
        ok: true,
        service: 'pigeon-life-server',
        version: 1,
        uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
        players: info.players,
        maxPlayers: info.maxPlayers,
        time: Number(info.world.time.toFixed(3)),
        weather: info.world.weather.current,
        weatherTarget: info.world.weather.to,
        storage: store.kind,
        adminEnabled: !!env.ADMIN_TOKEN
      });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store'
      });
      res.end(body);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Pigeon Life multiplayer server. Connect with a WebSocket. Health: /health\n');
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found\n');
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });

  httpServer.on('upgrade', (req, socket, head) => {
    const origin = req.headers.origin;
    if (origin && !allowAllOrigins && origins.indexOf(origin) < 0) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
    if (!allowIp(ip)) {
      socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      room.attach(ws, { ip });
    });
  });

  room.start();

  return {
    httpServer,
    wss,
    room,
    world,
    store,
    listen(port, host) {
      return new Promise((resolve) => {
        httpServer.listen(port, host, () => resolve(httpServer.address()));
      });
    },
    async close() {
      room.stop();
      await world.save();
      for (const client of wss.clients) {
        try { client.terminate(); } catch (e) { /* ignore */ }
      }
      await new Promise((resolve) => wss.close(() => resolve()));
      await new Promise((resolve) => httpServer.close(() => resolve()));
    }
  };
}

/* start only when run directly */
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain || process.env.PIGEON_SERVER_AUTOSTART === '1') {
  const port = Number(process.env.PORT || 2560);
  const host = process.env.HOST || '0.0.0.0';
  const app = await createServer(process.env);
  const address = await app.listen(port, host);
  console.log('[pigeon-life-server] listening on http://' + host + ':' + address.port + ' (WebSocket + /health)');
  console.log('[pigeon-life-server] storage:', app.store.kind, app.store.file ? app.store.file : '');
  console.log('[pigeon-life-server] admin commands:', process.env.ADMIN_TOKEN ? 'enabled' : 'disabled (set ADMIN_TOKEN to enable)');

  let closing = false;
  async function shutdown(signal) {
    if (closing) return;
    closing = true;
    console.log('[pigeon-life-server] shutting down (' + signal + ') and saving world settings');
    try { await app.close(); } catch (e) { /* ignore */ }
    process.exit(0);
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
