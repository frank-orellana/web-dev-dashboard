# Developer Console HTTP API

The Developer Console exposes a local HTTP+JSON API under `/console-api/*` (default port `5190`, overridable via `CONSOLE_PORT`) so AI agents, scripts, and other local or LAN apps can inspect service health, reuse already-running servers, and start, stop, or restart services without spawning duplicate processes.

## For agents: when to use this API

Before starting a dev server, preview server, local API, or tool app yourself:

1. **Ping the console:** `GET http://127.0.0.1:5190/console-api/health` (short timeout, ~1 s).
2. **If it responds `200 { "ok": true }`:** use the console API to inspect (`GET /console-api/services`) and manage (`ensure`, `restart`, `stop`) the service instead of launching a separate background process.
   - This avoids port collisions, shares logs in the user's console UI, and detects if a server is already running from another terminal or another worktree (`otherEnv`).
3. **If the console is not running (connection refused):** fall back to running the command directly as usual.

## Authentication

- **Localhost (`127.0.0.1`, `::1`):** always authorized without a token.
- **Remote / LAN devices:** must pair once using a 6-digit code generated on the host (`Devices` tab or `POST /console-api/devices/challenge`). The `Devices` tab also shows the same pairing link as a QR code (`http://<lan-address>:<port>/?pair=<token>`), which pairs a phone when scanned:
  - `POST /console-api/devices/pair` with `{ "code": "123456", "name": "My Agent" }` sets an `HttpOnly` cookie for browsers **and** returns `{ "ok": true, "device": {...}, "token": "<raw-token>" }` once.
  - Non-browser clients send `Authorization: Bearer <raw-token>` on every subsequent request.
  - The cookie's `Max-Age` matches the device's lifetime: it is set at pairing time, and a year when the device never expires. The server checks the expiry on every request, so a stale cookie still ends at `expiresAt`.
  - A device past its `expiresAt` is refused like an unknown one. It stays listed with `expired: true` until it is renewed with `PATCH /console-api/devices/:id` or revoked.
  - Unauthenticated remote requests receive `401 { "error": "untrusted_device", "pairingRequired": true }`.

### Devices

Trusted devices are stored in `CONSOLE_DEVICES` (default `~/.web-dev-dashboard/devices.json`). Only SHA-256 hashes of tokens are stored. Each device has `expiresAt` (ms since epoch, or `null` for never) and `expired`.

| Method & Path | Body | Description |
|---|---|---|
| `GET /console-api/devices` | — | Returns `{ devices, challenges, network, settings }`. `settings.defaultLifetimeDays` is the lifetime given to devices paired from now on. Pending codes appear in `challenges` until they expire or are used. |
| `POST /console-api/devices/challenge` | `{ "label": "Phone" }` (optional) | Creates a one-time pairing code (5 minutes) and returns `{ challenge: { code, token, label, expiresAt }, network }`. |
| `POST /console-api/devices/pair` | `{ "code": "123456" }` or `{ "token": "<raw-token>" }`, plus optional `name` | Pairs the calling device. See Authentication. |
| `PATCH /console-api/devices/:id` | `{ "name": "Lando's phone" }` and/or `{ "lifetimeDays": 30 }` or `{ "lifetimeDays": null }` | Renames the device and/or sets its lifetime from now. `lifetimeDays` is a whole number from 1 to 3650, or `null` for never. Returns `{ device, devices }`. Both fields are checked before anything is written, so an invalid `lifetimeDays` leaves the name unchanged. An empty body returns `400`. |
| `PATCH /console-api/devices/settings` | `{ "defaultLifetimeDays": 7 }` or `{ "defaultLifetimeDays": null }` | Sets the lifetime given to devices paired from now on. Existing devices keep their own expiry. Returns `{ settings }`. A missing key or an out-of-range value returns `400`. |
| `DELETE /console-api/devices/:id` | — | Revokes the device immediately. Returns `{ devices }`. |

Default lifetime: 7 days. Devices in a file written before lifetimes existed have no expiry and stay trusted. A missing or invalid `defaultLifetimeDays` in the file falls back to 7.

### Logs, scripts & console lifecycle

## Environment targeting (`:envId`)

- Use `primary` for the console's primary repository.
- Use `auto` together with `?path=<absolute-folder-path>` to resolve whichever registered environment matches your current working directory.

## Endpoints

### Discovery & health

| Method & Path | Description |
|---|---|
| `GET /console-api` | Returns a compact JSON index of available endpoints. |
| `GET /console-api/health` (alias `/ping`) | Fast liveness check: `{ ok, pid, port, uptimeMs, primaryEnvId, environments[] }`. |
| `GET /console-api/state` | Full snapshot of all environments, services, scripts, and network info. |
| `POST /console-api/health/refresh` | Forces an immediate HTTP + listening-port probe across all environments. |

### Services (compact status, ensure, start, stop, restart)

| Method & Path | Query / Body | Description |
|---|---|---|
| `GET /console-api/services` | `?env=primary` or `?path=<dir>`, `&refresh=true` | Compact list of services with `id`, `state`, `managed`, `url`, `pid`, `health`, `externalEnvName`, `externalPath`, `logKey`. |
| `GET /console-api/services/:envId/:serviceId` | `?path=<dir>&refresh=true&tail=30` | Single service status plus optional last `N` log lines. |
| `POST /console-api/services/:envId/:serviceId/ensure` | `?timeout=25000` or `{ "timeout": 25000 }` | **Idempotent:** if already `running` or `external`, returns immediately (`started: false`); otherwise starts it and waits until healthy. Returns `{ ready, started, url, status }`. |
| `POST /console-api/services/:envId/:serviceId/start` | `?wait=true&timeout=25000` or `{ "wait": true }` | Starts the service. With `wait=true`, waits until healthy or crashed before returning. |
| `POST /console-api/services/:envId/:serviceId/restart` | `?wait=true&timeout=25000` or `{ "wait": true }` | Stops the current process (including an external PID if detected) and starts a fresh instance from the environment folder. |
| `POST /console-api/services/:envId/:serviceId/stop` | — | Stops the managed or detected external process for this service. |

Service `state` values:
- `running`: started by the console and passing HTTP health checks.
- `starting`: started by the console and still warming up.
- `external`: running from this environment's folder, started outside the console.
- `otherEnv`: port/app is running from a different folder or registered environment (`externalEnvName` / `externalPath`).
- `self`: the developer console itself (`kind: "console"`), when the console manages its own folder. It is serving the request, so it is always running. `ensure` returns it as ready; `start`, `stop` and `restart` return `400`. Use `POST /console-api/console/restart` or `/console/stop` instead.
- `unhealthy` / `crashed` / `stopped`.

### Logs, scripts & console lifecycle

| Method & Path | Query / Body | Description |
|---|---|---|
| `GET /console-api/logs/:key` | `?tail=50` | Returns buffered log entries (`logKey` is returned on every service and script). |
| `DELETE /console-api/logs/:key` | — | Clears buffered logs for `:key`. |
| `POST /console-api/scripts/:envId/:scriptName/run` | `{ "args": "--full" }` | Runs a runnable `package.json` script and returns `{ runState }`. |
| `POST /console-api/scripts/:envId/:scriptName/stop` | — | Stops a running script. |
| `POST /console-api/console/restart` | — | Cleanly restarts the console server itself. |
| `POST /console-api/console/stop` | — | Stops managed services and shuts down the console server. |

## Quick examples

```sh
# 1. Check if the console is running
curl -s http://127.0.0.1:5190/console-api/health

# 2. List compact service statuses for the primary repo
curl -s "http://127.0.0.1:5190/console-api/services?env=primary&refresh=true"

# 3. Ensure `dev` is running and wait until ready (idempotent)
curl -s -X POST http://127.0.0.1:5190/console-api/services/primary/dev/ensure

# 4. Restart a tool server and wait until ready
curl -s -X POST "http://127.0.0.1:5190/console-api/services/primary/tool:controller/restart?wait=true"

# 5. Stop a service
curl -s -X POST http://127.0.0.1:5190/console-api/services/primary/preview/stop

# 6. Tail the last 40 log lines of `dev`
curl -s "http://127.0.0.1:5190/console-api/logs/svc:primary:dev?tail=40"

# 7. Call from an authorized remote device using a Bearer token
curl -s -H "Authorization: Bearer YOUR_DEVICE_TOKEN" http://192.168.1.42:5190/console-api/services
```
