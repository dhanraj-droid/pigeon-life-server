/* Pigeon Life server - the shared room: players, validation and broadcast.
 *
 * Authoritative design:
 *   - the server assigns every player id and session token
 *   - clients may only send state FOR THEIR OWN session; they never send data
 *     for another player, and they cannot choose or change another player's id
 *   - every movement message is checked (types, bounds, speed) before the
 *     server stores it and broadcasts it to the other players
 *   - world clock, weather and admin actions are decided only by the server
 */

import crypto from 'node:crypto';
import {
  BIRD_KINDS,
  FLAG,
  MAX_ALTITUDE,
  MIN_ALTITUDE,
  MAX_PLAYERS,
  MAX_VERTICAL_SPEED,
  NAME_PATTERN,
  ADMIN_NAME,
  SPAWN,
  SPEED_LIMITS,
  TICK_HZ,
  WORLD_BOUNDARY,
  clamp,
  isFiniteNumber,
  validBird
} from './rules.js';

const RECONNECT_GRACE_MS = 20000;
const MAX_VIOLATIONS = 40;
const STATE_MASK = 1023;

function round(value, digits) {
  const m = Math.pow(10, digits);
  return Math.round(value * m) / m;
}

function normaliseYaw(yaw) {
  let a = yaw % (Math.PI * 2);
  if (a > Math.PI) a -= Math.PI * 2;
  if (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest();
}

export class Room {
  constructor(options) {
    this.world = options.world;
    this.maxPlayers = options.maxPlayers || MAX_PLAYERS;
    this.adminName = options.adminName || ADMIN_NAME;
    this.adminTokenHash = options.adminToken ? sha256(options.adminToken) : null;
    this.now = options.now || (() => Date.now());
    this.random = options.random || Math.random;
    this.allowedOrigins = options.allowedOrigins || null;
    this.log = options.log || ((...args) => console.log(...args));

    this.clients = new Set();          /* every open socket */
    this.players = new Map();          /* id -> joined player */
    this.recent = new Map();           /* token -> recently left player (for resume) */
    this.playerSeq = 0;

    this.lastSnapshotAt = 0;
    this.lastWorldAt = 0;
    this.timer = null;
  }

  /* ---------------------------------------------------------------- loop -- */

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), Math.round(1000 / TICK_HZ));
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  tick() {
    const now = this.now();
    this.world.tick(now);

    if (this.players.size > 0) {
      if (now - this.lastSnapshotAt >= 1000 / TICK_HZ - 2) {
        this.lastSnapshotAt = now;
        this.broadcastSnapshot(now);
      }
      if (now - this.lastWorldAt >= 1000) {
        this.lastWorldAt = now;
        this.broadcastWorld(now);
      }
    }
    this.pruneRecent(now);
  }

  /* --------------------------------------------------------- connections -- */

  attach(ws, meta = {}) {
    const client = {
      ws,
      ip: meta.ip || 'unknown',
      id: null,
      token: null,
      name: null,
      bird: 'pigeon',
      admin: false,
      joined: false,
      x: SPAWN.x,
      y: 0,
      z: SPAWN.z,
      yaw: SPAWN.yaw,
      flags: FLAG.GROUNDED,
      lastSeq: 0,
      lastStateAt: 0,
      lastSpeed: 0,
      violations: 0,
      tokens: 90,               /* message bucket */
      tokensAt: this.now(),
      adminAttempts: 0,
      adminWindowAt: this.now(),
      closed: false
    };

    this.clients.add(client);

    ws.on('message', (data, isBinary) => {
      if (isBinary) return this.sendError(client, 'bad_message', 'Text messages only.');
      this.handleRaw(client, data.toString());
    });

    ws.on('close', () => this.detach(client));
    ws.on('error', () => { try { ws.terminate(); } catch (e) { /* ignore */ } });

    this.send(client, { t: 'hello', v: 1, maxPlayers: this.maxPlayers, adminEnabled: !!this.adminTokenHash });
  }

  detach(client) {
    if (client.closed) return;
    client.closed = true;
    this.clients.delete(client);

    if (client.joined && client.id && this.players.get(client.id) === client) {
      this.players.delete(client.id);
      this.recent.set(client.token, {
        id: client.id, name: client.name, bird: client.bird, admin: client.admin,
        x: client.x, y: client.y, z: client.z, yaw: client.yaw, flags: client.flags,
        expires: this.now() + RECONNECT_GRACE_MS
      });
      this.broadcast({ t: 'leave', id: client.id });
      this.log('[room] leave', client.name, 'players:', this.players.size);
    }
  }

  pruneRecent(now) {
    for (const [token, entry] of this.recent) {
      if (entry.expires <= now) this.recent.delete(token);
    }
  }

  /* ------------------------------------------------------------- helpers -- */

  send(client, message) {
    if (client.closed || !client.ws || client.ws.readyState !== 1) return;
    try { client.ws.send(JSON.stringify(message)); } catch (e) { /* socket is closing */ }
  }

  sendError(client, code, msg) {
    this.send(client, { t: 'error', code, msg });
  }

  broadcast(message) {
    const raw = JSON.stringify(message);
    for (const client of this.players.values()) {
      if (client.closed || client.ws.readyState !== 1) continue;
      try { client.ws.send(raw); } catch (e) { /* ignore */ }
    }
  }

  publicPlayer(client) {
    return { id: client.id, name: client.name, bird: client.bird, admin: client.admin };
  }

  broadcastWorld(now) {
    this.broadcast({ t: 'world', s: now, w: this.world.snapshot() });
  }

  broadcastSnapshot(now) {
    const list = [];
    for (const client of this.players.values()) {
      list.push([
        client.id,
        round(client.x, 3), round(client.y, 3), round(client.z, 3),
        round(client.yaw, 3),
        client.flags,
        client.lastSeq,
        round(client.lastSpeed, 2)
      ]);
    }
    this.broadcast({ t: 'snap', s: now, p: list });
  }

  /* --------------------------------------------------------------- input -- */

  handleRaw(client, raw) {
    const now = this.now();
    if (raw.length > 4096) { this.sendError(client, 'too_large', 'Message too large.'); return; }

    /* token bucket rate limit: 45 messages per second, bursts of 90 */
    const elapsed = Math.max(0, now - client.tokensAt) / 1000;
    client.tokensAt = now;
    client.tokens = Math.min(90, client.tokens + elapsed * 45);
    if (client.tokens < 1) { client.ws.close(4029, 'rate limited'); return; }
    client.tokens -= 1;

    let msg;
    try { msg = JSON.parse(raw); } catch (e) { this.sendError(client, 'bad_json', 'Invalid JSON.'); return; }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) { this.sendError(client, 'bad_json', 'Invalid message.'); return; }

    switch (msg.t) {
      case 'hello': return this.handleHello(client, msg, now);
      case 'auth': return this.handleAuth(client, msg, now);
      case 's': return this.handleState(client, msg, now);
      case 'bird': return this.handleBird(client, msg);
      case 'cmd': return this.handleCommand(client, msg);
      case 'weather': return this.handleWeather(client, msg);
      case 'ping': return this.send(client, { t: 'pong', c: msg.c, s: now });
      default: return this.sendError(client, 'unknown', 'Unknown message type.');
    }
  }

  verifyAdminToken(token, now, client) {
    if (!this.adminTokenHash) return false;
    if (typeof token !== 'string' || token.length === 0 || token.length > 200) return false;

    if (now - client.adminWindowAt > 300000) {
      client.adminWindowAt = now;
      client.adminAttempts = 0;
    }
    client.adminAttempts += 1;
    if (client.adminAttempts > 6) return false;

    const given = sha256(token);
    return crypto.timingSafeEqual(given, this.adminTokenHash);
  }

  handleHello(client, msg, now) {
    if (client.joined) { this.sendError(client, 'already_joined', 'Already in the world.'); return; }

    const name = typeof msg.name === 'string' ? msg.name.trim() : '';
    const bird = validBird(msg.bird) ? msg.bird : 'pigeon';

    if (!NAME_PATTERN.test(name)) {
      this.sendError(client, 'bad_name', 'Username must be 3-16 letters, numbers or underscores.');
      return;
    }

    /* is this a resume after a short network drop? */
    let resume = null;
    if (typeof msg.token === 'string' && msg.token) {
      const entry = this.recent.get(msg.token);
      if (entry && entry.expires > now && entry.name.toLowerCase() === name.toLowerCase()) {
        resume = entry;
        this.recent.delete(msg.token);
      }
    }

    const wantsAdmin = typeof msg.adminToken === 'string' && msg.adminToken.length > 0;
    let admin = (resume ? resume.admin : false) || client.admin;
    if (wantsAdmin) {
      if (this.verifyAdminToken(msg.adminToken, now, client)) admin = true;
      else if (name.toLowerCase() === this.adminName.toLowerCase()) {
        this.sendError(client, 'admin_denied', 'Administrator key was not accepted.');
        return;
      } else {
        this.sendError(client, 'admin_denied', 'Administrator key was not accepted.');
        return;
      }
    }

    /* the admin name is reserved for a verified administrator */
    if (name.toLowerCase() === this.adminName.toLowerCase() && !admin) {
      this.sendError(client, 'name_reserved', 'That name is reserved for the administrator.');
      return;
    }

    /* no two connected players with the same display name */
    for (const other of this.players.values()) {
      if (other.name.toLowerCase() === name.toLowerCase() && (!resume || other.id !== resume.id)) {
        this.sendError(client, 'name_taken', 'That name is already in use in the world.');
        return;
      }
    }

    if (this.players.size >= this.maxPlayers) {
      this.sendError(client, 'full', 'The world is full. Try again soon.');
      return;
    }

    let id, token, spawn;
    if (resume) {
      id = resume.id;
      token = client.token = msg.token;
      spawn = { x: resume.x, y: resume.y, z: resume.z, yaw: resume.yaw };
      client.flags = resume.flags;
    } else {
      this.playerSeq += 1;
      id = 'p' + this.playerSeq.toString(36) + crypto.randomBytes(3).toString('hex');
      token = crypto.randomBytes(18).toString('base64url');
      /* spawn in a tiny ring around the park spawn point so birds do not stack */
      const slot = this.players.size % 6;
      const angle = (slot / 6) * Math.PI * 2;
      const radius = slot === 0 ? 0 : 0.55;
      spawn = { x: SPAWN.x + Math.sin(angle) * radius, y: 0, z: SPAWN.z + Math.cos(angle) * radius, yaw: SPAWN.yaw };
    }

    client.id = id;
    client.token = token;
    client.name = name;
    client.bird = resume ? resume.bird : bird;
    client.admin = admin;
    client.joined = true;
    client.x = spawn.x;
    client.y = spawn.y;
    client.z = spawn.z;
    client.yaw = spawn.yaw;
    client.lastStateAt = now;
    client.lastSpeed = 0;
    client.violations = 0;

    this.players.set(id, client);
    this.log('[room] join', name, resume ? '(resumed)' : '', 'bird:', client.bird, 'players:', this.players.size);

    const players = [];
    for (const other of this.players.values()) {
      if (other !== client) players.push(this.publicPlayer(other));
    }

    this.send(client, {
      t: 'welcome',
      id: id,
      token: token,
      admin: admin,
      you: { x: spawn.x, y: spawn.y, z: spawn.z, yaw: spawn.yaw },
      world: this.world.snapshot(),
      players: players
    });

    this.broadcast({ t: 'join', p: this.publicPlayer(client) });
    this.broadcastWorld(now);
    this.broadcastSnapshot(now);
  }

  handleAuth(client, msg, now) {
    if (typeof msg.adminToken !== 'string' || !msg.adminToken) {
      this.send(client, { t: 'auth', ok: false, msg: this.adminTokenHash ? 'Enter the administrator key.' : 'Administrator controls are not enabled on this server.' });
      return;
    }
    if (!this.adminTokenHash) {
      this.send(client, { t: 'auth', ok: false, msg: 'Administrator controls are not enabled on this server.' });
      return;
    }
    if (!this.verifyAdminToken(msg.adminToken, now, client)) {
      this.send(client, { t: 'auth', ok: false, msg: 'Administrator key was not accepted.' });
      return;
    }
    client.admin = true;
    this.send(client, { t: 'auth', ok: true, msg: 'Administrator access confirmed by the server.' });
    if (client.joined) {
      this.broadcast({ t: 'join', p: this.publicPlayer(client) });
      this.broadcastWorld(now);
    }
  }

  handleState(client, msg, now) {
    if (!client.joined) { this.sendError(client, 'not_joined', 'Join the world first.'); return; }

    const p = msg.p;
    if (!Array.isArray(p) || p.length !== 3 || !isFiniteNumber(p[0]) || !isFiniteNumber(p[1]) || !isFiniteNumber(p[2])) {
      this.sendError(client, 'bad_state', 'Bad position.');
      return;
    }

    let x = p[0], y = p[1], z = p[2];
    const elapsed = clamp((now - client.lastStateAt) / 1000, 0.004, 1.0);

    /* bounds */
    x = clamp(x, -WORLD_BOUNDARY, WORLD_BOUNDARY);
    z = clamp(z, -WORLD_BOUNDARY, WORLD_BOUNDARY);
    y = clamp(y, MIN_ALTITUDE, MAX_ALTITUDE);

    /* speed check: how far could this bird really travel in the elapsed time? */
    const limits = SPEED_LIMITS[client.bird] || SPEED_LIMITS.pigeon;
    const fastest = Math.max(limits.ground, limits.air);
    const maxDistance = fastest * elapsed * 2.5 + 1.0;
    const dx = x - client.x;
    const dy = y - client.y;
    const dz = z - client.z;
    const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);

    if (distance > maxDistance || Math.abs(dy) > MAX_VERTICAL_SPEED * elapsed * 4 + 1.5) {
      client.violations += 1;
      if (client.violations >= MAX_VIOLATIONS) {
        this.sendError(client, 'kicked', 'Movement rejected by the server.');
        try { client.ws.close(4008, 'movement rejected'); } catch (e) { /* ignore */ }
        return;
      }
      /* the server keeps its own last good position and tells the client */
      this.send(client, { t: 'corr', p: [round(client.x, 3), round(client.y, 3), round(client.z, 3)] });
      return;
    }

    const yaw = isFiniteNumber(msg.r) ? normaliseYaw(msg.r) : client.yaw;
    const flags = isFiniteNumber(msg.f) ? (msg.f | 0) & STATE_MASK : client.flags;

    client.x = x;
    client.y = y;
    client.z = z;
    client.yaw = yaw;
    client.flags = flags;
    if (isFiniteNumber(msg.q)) client.lastSeq = msg.q | 0;
    client.lastStateAt = now;
    client.lastSpeed = elapsed > 0 ? distance / elapsed : 0;
  }

  handleBird(client, msg) {
    if (!client.joined) { this.sendError(client, 'not_joined', 'Join the world first.'); return; }
    if (!validBird(msg.b)) { this.sendError(client, 'bad_bird', 'Unknown bird.'); return; }
    if (client.bird === msg.b) return;
    client.bird = msg.b;
    client.violations = 0;
    this.broadcast({ t: 'bird', id: client.id, b: client.bird });
  }

  requireAdmin(client) {
    if (client.joined && client.admin) return true;
    this.send(client, { t: 'admin', ok: false, msg: 'Administrator access required.' });
    return false;
  }

  handleCommand(client, msg) {
    if (!this.requireAdmin(client)) return;
    const result = this.world.applyCommand(msg.c);
    this.send(client, { t: 'admin', ok: result.ok, msg: result.msg });
    this.broadcastWorld(this.now());
  }

  handleWeather(client, msg) {
    if (!this.requireAdmin(client)) return;
    const now = this.now();
    const weather = this.world.weather;
    let result = { ok: false, msg: 'Unknown weather action.' };

    if (msg.action === 'set' && typeof msg.type === 'string') {
      this.world.setWeather(msg.type);
      result = { ok: true, msg: 'Weather set.' };
    } else if (msg.action === 'auto') {
      this.world.setWeatherAuto(!weather.auto);
      result = { ok: true, msg: '' };
    } else if (msg.action === 'intensity' && isFiniteNumber(msg.value)) {
      this.world.setIntensity(msg.value);
      result = { ok: true, msg: '' };
    } else if (msg.action === 'thunder') {
      this.world.triggerThunder();
      result = { ok: true, msg: 'Thunder triggered.' };
    }

    if (result.msg) this.send(client, { t: 'admin', ok: result.ok, msg: result.msg });
    this.broadcastWorld(now);
  }

  /* ---------------------------------------------------------------- info -- */

  stats() {
    return {
      players: this.players.size,
      maxPlayers: this.maxPlayers,
      connections: this.clients.size,
      world: this.world.snapshot()
    };
  }
}

export { BIRD_KINDS };
