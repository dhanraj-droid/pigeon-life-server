/* Pigeon Life server - shared rules and validation limits.
 * These values mirror the public game data in js/birds.js and js/world.js.
 * The server keeps its own copy so it never trusts numbers sent by a client. */

export const DAY_SECONDS = 600;            /* one full day = 10 real minutes (js/time.js) */
export const BIRD_KINDS = ['pigeon', 'eagle', 'sparrow', 'crow', 'parrot', 'owl'];
export const WEATHER_TYPES = ['clear', 'cloudy', 'windy', 'rain', 'thunderstorm'];
export const MAX_PLAYERS = 24;
export const WORLD_BOUNDARY = 156;         /* js/world.js: world.boundary */
export const MAX_ALTITUDE = 46.5;          /* js/player.js: maxAltitude = 46 */
export const MIN_ALTITUDE = -1;
export const TICK_HZ = 15;
export const NAME_PATTERN = /^[a-zA-Z0-9_]{3,16}$/;
export const ADMIN_NAME = 'DhanrajDev';
export const SPAWN = { x: 0, z: 9.5, yaw: Math.PI };

/* Maximum speed (metres per second) a bird can really reach, from js/birds.js:
 *   walk/run speed, flight speed * 1.35 (dive 3.0 for the eagle),
 *   burst clamp flySpeed * 2.2, glide flySpeed * 1.45.
 * Used to reject teleports and speed hacks with a generous safety margin. */
export const SPEED_LIMITS = {
  pigeon: { ground: 2.5, air: 10.2 },
  eagle: { ground: 2.0, air: 31.6 },
  sparrow: { ground: 2.9, air: 14.1 },
  crow: { ground: 2.4, air: 11.1 },
  parrot: { ground: 2.0, air: 16.3 },
  owl: { ground: 1.7, air: 10.3 }
};

export const MAX_VERTICAL_SPEED = 8.5;

/* State flags sent by clients and rebroadcast by the server. */
export const FLAG = {
  FLYING: 1,
  LANDING: 2,
  GLIDING: 4,
  DIVING: 8,
  RUNNING: 16,
  GROUNDED: 32,
  BURST: 64,
  NIGHT_VISION: 128,
  CARRYING: 256,
  MOVING: 512
};

export function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

export function clamp(value, min, max) {
  return value < min ? min : (value > max ? max : value);
}

export function validBird(kind) {
  return BIRD_KINDS.indexOf(kind) >= 0;
}
