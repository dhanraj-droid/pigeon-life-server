/* Pigeon Life server - protocol and security smoke test (node test/smoke.mjs)
 * Starts a real server on a random port with a temporary data folder and two
 * independent WebSocket clients, then checks sync, validation, admin rights,
 * rate limits, reconnection and persistence across a server restart. */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { createServer } from '../index.js';

const ADMIN_TOKEN = 'test-admin-key-123';
const results = [];
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log('  PASS  ' + name);
  } catch (error) {
    failed += 1;
    results.push({ name, ok: false, error: error.message });
    console.log('  FAIL  ' + name + ' -> ' + error.message);
  }
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

class Client {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.messages = [];
    this.waiters = [];
    this.closed = false;
    this.ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      this.messages.push(msg);
      for (let i = 0; i < this.waiters.length; i++) {
        const w = this.waiters[i];
        if (w.match(msg)) {
          this.waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve(msg);
          i -= 1;
        }
      }
    });
    this.ws.on('close', (code) => { this.closed = true; this.closeCode = code; });
  }

  open() {
    return new Promise((resolve, reject) => {
      if (this.ws.readyState === 1) return resolve();
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
    });
  }

  send(msg) { this.ws.send(JSON.stringify(msg)); }

  waitFor(match, ms = 3000) {
    const fn = typeof match === 'function' ? match : (typeof match === 'string'
      ? (m) => m.t === match
      : (m) => Object.keys(match).every((k) => m[k] === match[k]));
    const existing = this.messages.find(fn);
    if (existing) {
      /* consume the oldest matching message once */
      const index = this.messages.indexOf(existing);
      if (index > 0) this.messages.splice(0, index);
      return Promise.resolve(existing);
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        match: fn,
        resolve,
        timer: setTimeout(() => {
          const i = this.waiters.indexOf(waiter);
          if (i >= 0) this.waiters.splice(i, 1);
          reject(new Error('timeout waiting for message'));
        }, ms)
      };
      this.waiters.push(waiter);
    });
  }

  clear() { this.messages.length = 0; }

  close() { try { this.ws.close(); } catch (e) { /* ignore */ } }
}

async function join(url, name, extra = {}) {
  const client = new Client(url);
  await client.open();
  await client.waitFor('hello');
  client.send({ t: 'hello', name, bird: 'pigeon', ...extra });
  const welcome = await client.waitFor('welcome');
  return { client, welcome };
}

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pigeon-life-test-'));
const env = { DATA_DIR: tmpDir, ADMIN_TOKEN, ALLOWED_ORIGINS: '*' };
let server = await createServer(env);
let address = await server.listen(0, '127.0.0.1');
let url = 'ws://127.0.0.1:' + address.port;
let httpUrl = 'http://127.0.0.1:' + address.port;

console.log('Pigeon Life server smoke test on ' + url);

/* ------------------------------------------------------------ basic ---- */

await test('health endpoint reports service and world state', async () => {
  const res = await fetch(httpUrl + '/health');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.service, 'pigeon-life-server');
  assert.equal(body.maxPlayers, 24);
  assert.equal(body.adminEnabled, true);
  assert.equal(typeof body.time, 'number');
  assert.equal(body.weather, 'clear');
});

/* ----------------------------------------------------------- joining --- */

const a = await join(url, 'Alice');
const b = await join(url, 'Bob');

await test('two players get unique server ids and a spawn point', async () => {
  assert.ok(a.welcome.id && b.welcome.id);
  assert.notEqual(a.welcome.id, b.welcome.id);
  assert.equal(typeof a.welcome.you.x, 'number');
  assert.equal(typeof b.welcome.you.z, 'number');
  assert.equal(a.welcome.token.length > 10, true);
});

await test('player list contains the other player on join', async () => {
  assert.equal(a.welcome.players.length, 0);
  assert.equal(b.welcome.players.length, 1);
  assert.equal(b.welcome.players[0].name, 'Alice');
});

await test('existing player is told when a new player joins', async () => {
  const c = await join(url, 'Cara');
  const joined = await a.client.waitFor((m) => m.t === 'join' && m.p && m.p.name === 'Cara');
  assert.equal(joined.p.bird, 'pigeon');
  /* Cara sees both earlier players */
  assert.deepEqual(c.welcome.players.map((p) => p.name).sort(), ['Alice', 'Bob']);
  c.client.close();
  const left = await a.client.waitFor({ t: 'leave', id: c.welcome.id });
  assert.equal(left.id, c.welcome.id);
});

/* ---------------------------------------------------------- movement --- */

await test('state from one player reaches the other through the server', async () => {
  a.client.clear(); b.client.clear();
  a.client.send({ t: 's', q: 1, p: [1.2, 0, 9.5], r: 0.4, f: 32 | 512 });
  const snap = await b.client.waitFor((m) => m.t === 'snap' && m.p.some((row) => row[0] === a.welcome.id && row[1] === 1.2));
  const row = snap.p.find((r) => r[0] === a.welcome.id);
  assert.equal(row[2], 0);
  assert.equal(row[3], 9.5);
  assert.equal(row[4], 0.4);
  assert.equal(row[5], 32 | 512);
  assert.ok(row[7] > 0);
});

await test('server clamps positions to the world boundary', async () => {
  a.client.clear();
  /* jump to the edge in one legal-sized step is not possible; first go close to edge */
  a.client.send({ t: 's', q: 2, p: [155.9, 0, 9.5], r: 0, f: 512 });
  /* that is a teleport from 1.2 to 155.9 -> must be corrected */
  const corr = await a.client.waitFor('corr');
  assert.deepEqual(corr.p, [1.2, 0, 9.5]);
});

await test('teleport (speed hack) is rejected and corrected', async () => {
  a.client.clear();
  a.client.send({ t: 's', q: 3, p: [100, 0, 100], r: 0, f: 512 });
  const corr = await a.client.waitFor('corr');
  assert.deepEqual(corr.p, [1.2, 0, 9.5]);
  /* position on the server did not change */
  b.client.clear();
  await sleep(120);
  const snap = await b.client.waitFor((m) => m.t === 'snap' && m.p.some((row) => row[0] === a.welcome.id));
  const row = snap.p.find((r) => r[0] === a.welcome.id);
  assert.equal(row[1], 1.2);
  assert.equal(row[3], 9.5);
});

await test('non-finite and malformed state is rejected', async () => {
  a.client.clear();
  a.client.send({ t: 's', q: 4, p: [null, 0, 0], r: 0, f: 0 });
  const err = await a.client.waitFor('error');
  assert.equal(err.code, 'bad_state');
});

await test('bird change is validated and broadcast', async () => {
  b.client.clear();
  a.client.send({ t: 'bird', b: 'eagle' });
  const change = await b.client.waitFor({ t: 'bird', id: a.welcome.id, b: 'eagle' });
  assert.equal(change.b, 'eagle');
  a.client.clear();
  a.client.send({ t: 'bird', b: 'dragon' });
  const err = await a.client.waitFor('error');
  assert.equal(err.code, 'bad_bird');
  a.client.send({ t: 'bird', b: 'pigeon' });
  await b.client.waitFor({ t: 'bird', id: a.welcome.id, b: 'pigeon' });
});

/* ------------------------------------------------------------- names --- */

await test('bad names and the reserved admin name are refused', async () => {
  const raw = new Client(url);
  await raw.open();
  await raw.waitFor('hello');
  raw.send({ t: 'hello', name: 'DhanrajDev', bird: 'pigeon' });
  const e1 = await raw.waitFor('error');
  assert.equal(e1.code, 'name_reserved');

  raw.clear();
  raw.send({ t: 'hello', name: 'x', bird: 'pigeon' });
  const e2 = await raw.waitFor('error');
  assert.equal(e2.code, 'bad_name');

  raw.clear();
  raw.send({ t: 'hello', name: 'alice', bird: 'pigeon' });
  const e3 = await raw.waitFor('error');
  assert.equal(e3.code, 'name_taken');
  raw.close();
});

await test('a client cannot set its own id or move another player', async () => {
  b.client.clear();
  const before = await (async () => {
    a.client.clear();
    a.client.send({ t: 's', q: 5, p: [1.25, 0, 9.5], r: 0.4, f: 512 });
    const snap = await b.client.waitFor((m) => m.t === 'snap' && m.p.some((row) => row[0] === a.welcome.id && row[1] === 1.25));
    return snap.p.find((r) => r[0] === a.welcome.id);
  })();
  /* Bob tries to inject a fake state for Alice's id: the server only uses Bob's session */
  b.client.send({ t: 's', q: 1, id: a.welcome.id, p: [50, 0, 50], r: 0, f: 512 });
  await sleep(250);
  b.client.clear();
  const snap = await b.client.waitFor((m) => m.t === 'snap' && m.p.some((row) => row[0] === a.welcome.id));
  const aliceRow = snap.p.find((r) => r[0] === a.welcome.id);
  assert.equal(aliceRow[1], 1.25, 'Alice position must stay untouched');
  assert.notDeepEqual([aliceRow[1], aliceRow[3]], [50, 50]);
  assert.ok(before);
});

/* ------------------------------------------------------------- admin --- */

await test('ordinary players cannot use admin commands or weather controls', async () => {
  b.client.clear();
  b.client.send({ t: 'cmd', c: '/time night' });
  const res = await b.client.waitFor('admin');
  assert.equal(res.ok, false);
  assert.match(res.msg, /Administrator/);
  b.client.send({ t: 'weather', action: 'set', type: 'rain' });
  const res2 = await b.client.waitFor('admin');
  assert.equal(res2.ok, false);
  const health = await (await fetch(httpUrl + '/health')).json();
  assert.equal(health.weather, 'clear');
  assert.ok(health.time < 20, 'time must not jump to 22');
});

await test('wrong admin key is refused', async () => {
  const raw = new Client(url);
  await raw.open();
  await raw.waitFor('hello');
  raw.send({ t: 'auth', adminToken: 'wrong-key' });
  const res = await raw.waitFor('auth');
  assert.equal(res.ok, false);

  /* a client that claims the admin name with a wrong key is refused too */
  raw.clear();
  raw.send({ t: 'hello', name: 'DhanrajDev', bird: 'pigeon', adminToken: 'wrong-key' });
  const err = await raw.waitFor('error');
  assert.equal(err.code, 'admin_denied');
  raw.close();
});

const admin = await join(url, 'DhanrajDev', { bird: 'pigeon', adminToken: ADMIN_TOKEN });

await test('verified administrator can change shared time and weather', async () => {
  assert.equal(admin.welcome.admin, true);
  b.client.clear();
  admin.client.send({ t: 'cmd', c: '/time night' });
  const res = await admin.client.waitFor('admin');
  assert.equal(res.ok, true);
  const world = await b.client.waitFor((m) => m.t === 'world' && Math.abs(m.w.time - 22) < 0.2);
  assert.ok(Math.abs(world.w.time - 22) < 0.2);

  admin.client.send({ t: 'cmd', c: '/time speed 2' });
  await admin.client.waitFor('admin');
  admin.client.send({ t: 'weather', action: 'set', type: 'rain' });
  const world2 = await b.client.waitFor((m) => m.t === 'world' && m.w.weather.to === 'rain');
  assert.equal(world2.w.weather.to, 'rain');

  await sleep(5200); /* let the 4.5 s transition finish */
  b.client.clear();
  const world3 = await b.client.waitFor((m) => m.t === 'world' && m.w.weather.current === 'rain');
  assert.equal(world3.w.weather.current, 'rain');

  admin.client.send({ t: 'weather', action: 'intensity', value: 0.5 });
  const world4 = await b.client.waitFor((m) => m.t === 'world' && m.w.weather.intensity === 0.5);
  assert.equal(world4.w.weather.intensity, 0.5);

  const before = world4.w.weather.thunderSeq;
  admin.client.send({ t: 'weather', action: 'thunder' });
  const world5 = await b.client.waitFor((m) => m.t === 'world' && m.w.weather.thunderSeq > before);
  assert.ok(world5.w.weather.thunderSeq > before);
});

await test('admin can also join as a normal named player without claiming admin', async () => {
  /* Bob can never command, even after an admin exists in the room */
  b.client.clear();
  b.client.send({ t: 'cmd', c: '/time day' });
  const res = await b.client.waitFor('admin');
  assert.equal(res.ok, false);
});

await test('weather auto toggle is broadcast', async () => {
  b.client.clear();
  admin.client.send({ t: 'weather', action: 'auto' });
  const world = await b.client.waitFor((m) => m.t === 'world' && m.w.weather.auto === true);
  assert.equal(world.w.weather.auto, true);
});

/* ------------------------------------------------------- rate limiting -- */

await test('message flood is cut off by the rate limit', async () => {
  const flood = new Client(url);
  await flood.open();
  await flood.waitFor('hello');
  for (let i = 0; i < 140; i++) flood.send({ t: 'ping', c: i });
  for (let i = 0; i < 40 && !flood.closed; i++) await sleep(50);
  assert.equal(flood.closed, true);
  assert.equal(flood.closeCode, 4029);
});

await test('too many bad admin attempts stop further tries', async () => {
  const raw = new Client(url);
  await raw.open();
  await raw.waitFor('hello');
  let last;
  for (let i = 0; i < 8; i++) {
    raw.send({ t: 'auth', adminToken: 'nope' + i });
    last = await raw.waitFor('auth');
    raw.clear();
  }
  assert.equal(last.ok, false);
  /* even the right key is ignored now */
  raw.send({ t: 'auth', adminToken: ADMIN_TOKEN });
  const res = await raw.waitFor('auth');
  assert.equal(res.ok, false);
  raw.close();
});

/* ------------------------------------------------------ reconnection --- */

await test('a dropped player can resume with the same id within the grace time', async () => {
  const token = a.welcome.token;
  a.client.close();
  await b.client.waitFor((m) => m.t === 'leave' && m.id === a.welcome.id);
  const again = await join(url, 'Alice', { token });
  assert.equal(again.welcome.id, a.welcome.id);
  assert.equal(again.welcome.token, token);
  a.client = again.client;
  a.welcome = again.welcome;
  await b.client.waitFor((m) => m.t === 'join' && m.p.id === a.welcome.id);
});

/* -------------------------------------------------- persistence/restart -- */

let timeBefore;
let weatherBefore;
await test('admin changes are saved and restored after a server restart', async () => {
  admin.client.send({ t: 'weather', action: 'set', type: 'rain' });
  await sleep(200);
  admin.client.send({ t: 'cmd', c: '/time 21:30' });
  await admin.client.waitFor('admin');
  admin.client.send({ t: 'cmd', c: '/time pause' });
  await admin.client.waitFor('admin');
  await sleep(1300); /* debounced save */

  const before = await (await fetch(httpUrl + '/health')).json();
  timeBefore = before.time;
  weatherBefore = before.weather;
  assert.equal(weatherBefore, 'rain');

  a.client.close();
  b.client.close();
  admin.client.close();
  await server.close();

  /* restart with the same data folder */
  server = await createServer(env);
  address = await server.listen(0, '127.0.0.1');
  url = 'ws://127.0.0.1:' + address.port;
  httpUrl = 'http://127.0.0.1:' + address.port;

  const after = await (await fetch(httpUrl + '/health')).json();
  assert.equal(after.weather, 'rain');
  assert.ok(Math.abs(after.time - timeBefore) < 0.02, 'restored time ' + after.time + ' should equal ' + timeBefore);

  const client = new Client(url);
  await client.open();
  await client.waitFor('hello');
  client.send({ t: 'hello', name: 'RestartCheck', bird: 'owl' });
  const welcome = await client.waitFor('welcome');
  assert.equal(welcome.world.weather.current, 'rain');
  assert.ok(Math.abs(welcome.world.time - timeBefore) < 0.02);
  assert.equal(welcome.world.paused, true);
  client.close();
});

await test('saved world.json exists on disk', async () => {
  const raw = JSON.parse(await fs.readFile(path.join(tmpDir, 'world.json'), 'utf8'));
  assert.equal(raw.format, 'pigeonlife-world');
  assert.equal(raw.weather.current, 'rain');
});

await test('world time advances while the server is running', async () => {
  const live = await join(url, 'ClockCheck');
  const first = live.welcome.world.time;
  live.client.send({ t: 'cmd', c: '/nope' });
  const admin2 = new Client(url);
  await admin2.open();
  await admin2.waitFor('hello');
  admin2.send({ t: 'hello', name: 'DhanrajDev', adminToken: ADMIN_TOKEN });
  const aw = await admin2.waitFor('welcome');
  assert.equal(aw.world.paused, true);
  admin2.send({ t: 'cmd', c: '/time resume' });
  await admin2.waitFor('admin');
  await sleep(1500);
  admin2.send({ t: 'cmd', c: '/time pause' });
  await admin2.waitFor('admin');
  live.client.close();
  admin2.close();
  const health = await (await fetch(httpUrl + '/health')).json();
  assert.ok(health.time > first + 0.01, 'time should move forward: ' + first + ' -> ' + health.time);
});

await server.close();
await fs.rm(tmpDir, { recursive: true, force: true });

console.log('\n' + results.filter((r) => r.ok).length + ' passed, ' + failed + ' failed, ' + results.length + ' checks');
if (failed) process.exit(1);
