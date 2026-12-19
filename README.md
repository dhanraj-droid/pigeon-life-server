# Pigeon Life multiplayer server

A small Node.js server that turns the Pigeon Life website into one shared world.
It uses a WebSocket connection (`ws`) and keeps the authoritative world clock,
weather, player list and admin commands. The game frontend stays a static site
(Surge.sh); this folder is the separate cloud backend.

## Run it on your PC (for testing)

```bash
cd "Pigeon Life/server"
npm install
npm start
```

- WebSocket: `ws://127.0.0.1:2560`
- Health: `http://127.0.0.1:2560/health`
- Open the game from `http://127.0.0.1:8123/` (`py -3 serve.py --port 8123` in the
  Pigeon Life folder) so the server's origin allow-list accepts it.
- Open the game with `?server=ws://127.0.0.1:2560` to use a different address, or
  change `<meta name="pigeon-server">` in `index.html`.

Environment variables:

| Name | Default | Purpose |
| --- | --- | --- |
| `PORT` | `2560` | Port to listen on (cloud hosts set this) |
| `HOST` | `0.0.0.0` | Interface to bind |
| `ADMIN_TOKEN` | (empty) | Secret key for the administrator. Empty = admin controls off |
| `ALLOWED_ORIGINS` | Surge site + local ports | Comma separated browser origins, or `*` |
| `DATA_DIR` | `server/data` | Folder for `world.json` |
| `KV_REST_API_URL`, `KV_REST_API_TOKEN` | (empty) | Optional Upstash/Vercel KV store for persistent world settings on hosts with a temporary disk |

## Tests

```bash
cd "Pigeon Life/server"
npm test                      # 22 protocol/security/persistence checks
```

Two-browser test (starts this server and the static site by itself):

```bash
cd "Pigeon Life"
node tests/multiplayer-browser.mjs
```

## Deploy on Render (free)

1. Put the contents of this `server` folder in a public Git repository
   (`package.json` and `render.yaml` at the top level).
2. Sign in at <https://dashboard.render.com> (free, no card needed) and choose
   **New > Blueprint**, then paste the repository URL.
3. Render reads `render.yaml` and creates the free web service
   `pigeon-life-server`. When it asks for `ADMIN_TOKEN`, type a long random
   secret. Keep it private: it is the administrator key for the game login.
4. Wait for the deploy. The public address is
   `https://pigeon-life-server.onrender.com`
   (WebSocket: `wss://pigeon-life-server.onrender.com`, health:
   `https://pigeon-life-server.onrender.com/health`).
5. Put that WebSocket address in `<meta name="pigeon-server">` in the game's
   `index.html` and upload the game folder to Surge again.

### Free plan limits (checked December 2026)

- 512 MB RAM, 0.1 CPU, one instance.
- The service sleeps after 15 minutes with **no inbound WebSocket message or HTTP
  request**. While at least one player has the game open, the client sends a
  signal every 15 seconds (and movement updates while playing), so the server
  stays awake during play. When everybody has left, it sleeps. The next visitor
  wakes it in about one minute; the game shows **Reconnecting…** meanwhile.
- 750 instance hours per month. A sleeping service uses no hours.
- No persistent disk on the free plan. `world.json` survives a normal process
  restart on the same instance, but is lost when the service sleeps, restarts
  fresh or redeploys. World time and automatic weather do not need storage:
  time is computed from the server clock and saved settings are restored when
  the file survives. To keep admin overrides for certain, connect a free
  Upstash-compatible Redis store and set `KV_REST_API_URL` and
  `KV_REST_API_TOKEN` in Render.
- WebSocket connections are allowed with no fixed time limit.

## Admin

- Log in as `DhanrajDev` with the local administrator password. When the game is
  online, the server must also accept that password as `ADMIN_TOKEN`. It is sent
  once over the encrypted WebSocket and kept only in memory.
- The server checks the admin flag again for every time/weather command. Other
  players get "Administrator access required." and cannot open the panel.
- Forgot the key? Change `ADMIN_TOKEN` in the Render dashboard (Environment) and
  restart the service. The local password stays as it is.

## API summary (WebSocket JSON)

Client to server: `hello`, `auth`, `s` (player state, ~15 per second), `bird`,
`cmd` (admin), `weather` (admin), `ping`.

Server to client: `hello`, `welcome`, `join`, `leave`, `bird`, `snap` (15 per
second), `world` (1 per second and on change), `corr`, `auth`, `admin`, `pong`,
`error`.

Security: server-assigned player ids and session tokens, name and bird
validation, finite-number checks, world bounds, per-bird speed limits with a
safety margin, message rate limit (45/s), per-IP connection limit (30/min),
limited admin-key attempts, origin allow-list, 4 KB message size limit.
