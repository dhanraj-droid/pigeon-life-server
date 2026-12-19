/* Pigeon Life server - tiny persistent store for world settings.
 *
 * Two backends:
 *   - local JSON file (default, used on a PC and during tests)
 *   - Upstash / Vercel KV compatible REST key-value store, enabled when
 *     KV_REST_API_URL and KV_REST_API_TOKEN are set (free hosters such as
 *     Render wipe the local disk when a free service spins down or redeploys).
 * No credentials are ever sent to the game client. */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KEY = 'pigeonlife:world:v1';

function createFileStore(dir) {
  const file = path.join(dir, 'world.json');
  return {
    kind: 'file',
    file,
    async load() {
      try {
        const raw = await fs.readFile(file, 'utf8');
        return JSON.parse(raw);
      } catch (error) {
        if (error && error.code === 'ENOENT') return null;
        console.warn('[store] could not read world.json:', error.message);
        return null;
      }
    },
    async save(data) {
      try {
        await fs.mkdir(dir, { recursive: true });
        const tmp = file + '.' + process.pid + '.tmp';
        await fs.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
        await fs.rename(tmp, file);
      } catch (error) {
        console.warn('[store] could not write world.json:', error.message);
      }
    }
  };
}

function createKvStore(url, token) {
  const base = url.replace(/\/+$/, '');
  return {
    kind: 'kv',
    async load() {
      try {
        const response = await fetch(base + '/get/' + encodeURIComponent(KEY), {
          headers: { Authorization: 'Bearer ' + token }
        });
        if (!response.ok) return null;
        const body = await response.json();
        if (!body || body.result === null || body.result === undefined) return null;
        return typeof body.result === 'string' ? JSON.parse(body.result) : body.result;
      } catch (error) {
        console.warn('[store] KV load failed:', error.message);
        return null;
      }
    },
    async save(data) {
      try {
        await fetch(base + '/set/' + encodeURIComponent(KEY), {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify(data)
        });
      } catch (error) {
        console.warn('[store] KV save failed:', error.message);
      }
    }
  };
}

export function createStore(env) {
  if (env.KV_REST_API_URL && env.KV_REST_API_TOKEN) {
    return createKvStore(env.KV_REST_API_URL, env.KV_REST_API_TOKEN);
  }
  const dir = env.DATA_DIR ? path.resolve(env.DATA_DIR) : path.join(HERE, 'data');
  return createFileStore(dir);
}
