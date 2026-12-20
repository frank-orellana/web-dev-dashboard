# Developer Console HTTP API

The Developer Console exposes a local HTTP+JSON API under `/console-api/*` (default port `5190`, overridable via `CONSOLE_PORT`) so AI agents, scripts, and other local or LAN apps can inspect service health, reuse already-running servers, and start, stop, or restart services without spawning duplicate processes.

## For agents: when to use this API

Before starting a dev server, preview server, local API, or tool app yourself:

1. **Ping the console:** `GET http://127.0.0.1:5190/console-api/health` (short timeout, ~1 s).
2. **If it responds `200 { "ok": true }`:** use the console API to inspect (`GET /console-api/services`) and manage (`ensure`, `restart`, `stop`) the service instead of launching a separate background process.
   - This avoids port collisions, shares logs in the user's console UI, and detects if a server is already running from another terminal or another worktree (`otherEnv`).
3. **If the console is not running (connection refused):** fall back to running the command directly as usual.

## Authentication

- **Localhost (`127.0.0.1`, `::1`):** always authorized without a token, when the request also names a local host (`localhost`, `127.0.0.1` or `[::1]`) in its `Host` header.
- **The console listens on `127.0.0.1` by default.** Other devices can reach it only after network access is turned on in the `Devices` tab (or `CONSOLE_HOST` is set) and the console restarts. HTTPS is optional; see [Network access](#network-access).
- **Remote / LAN devices:** must pair once using a 6-digit code generated on the host (`Devices` tab or `POST /console-api/devices/challenge`). The `Devices` tab also shows the same pairing link as a QR code (`http://<lan-address>:<port>/?pair=<token>`, or `https://` when HTTPS is on), which pairs a phone when scanned:
  - `POST /console-api/devices/pair` with `{ "code": "123456", "name": "My Agent" }` sets an `HttpOnly` cookie for browsers **and** returns `{ "ok": true, "device": {...}, "token": "<raw-token>" }` once.
  - Non-browser clients send `Authorization: Bearer <raw-token>` on every subsequent request.
  - The cookie's `Max-Age` matches the device's lifetime: it is set at pairing time, and a year when the device never expires. The server checks the expiry on every request, so a stale cookie still ends at `expiresAt`.
  - A device past its `expiresAt` is refused like an unknown one. It stays listed with `expired: true` until it is renewed with `PATCH /console-api/devices/:id` or revoked.
  - Unauthenticated remote requests receive `401 { "error": "untrusted_device", "pairingRequired": true }`.
  - Failed pairing attempts are limited: after 5 failures from one address, or 30 in total within 10 minutes, `POST /devices/pair` returns `429 { "error": "too_many_attempts" }` with a `Retry-After` header (seconds) for 10 minutes.

### Request rules

These apply to every request, from this PC or any other device:

- **Other websites are refused.** A request with an `Origin` header whose host differs from the console's `Host`, or with `Sec-Fetch-Site: cross-site`, gets `403 { "error": "cross_site_request" }`.
- **Local requests must use a local name.** A request from this PC whose `Host` is not `localhost`, `127.0.0.1` or `[::1]` gets `403 { "error": "foreign_host" }`.
- **Bodies must be JSON.** A `POST`, `PUT`, `PATCH` or `DELETE` with a body and any `Content-Type` other than `application/json` gets `415 { "error": "unsupported_media_type" }`. Send `Content-Type: application/json` with every JSON body, including from scripts.
- **Host-only routes.** These routes return `403 { "error": "host_only" }` to any device other than this PC: `POST /devices/challenge`, `PATCH /devices/settings`, `PATCH` and `DELETE /devices/:id`, `GET` and `PATCH /access`, `POST /environments`, `PATCH` and `DELETE /environments/:id`, `POST /console/restart`, and `POST /console/stop`.
- **Responses** include `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and `Cross-Origin-Resource-Policy: same-origin`. The UI pages also send a Content Security Policy.

### Devices

Trusted devices are stored in `CONSOLE_DEVICES` (default `~/.web-dev-dashboard/devices.json`). Only SHA-256 hashes of tokens are stored. Each device has `expiresAt` (ms since epoch, or `null` for never) and `expired`. The file is written readable only by its owner where the system supports file modes.

| Method & Path | Body | Description |
|---|---|---|
| `GET /console-api/devices` | — | Returns `{ devices, challenges, network, settings }`. `settings.defaultLifetimeDays` is the lifetime given to devices paired from now on. Pending codes appear in `challenges` until they expire or are used. From a paired device, `challenges` lists only `{ label, expiresAt }`: the codes and tokens are shown only on this PC. |
| `POST /console-api/devices/challenge` | `{ "label": "Phone" }` (optional) | **Host only.** Creates a one-time pairing code (5 minutes) and returns `{ challenge: { code, token, label, expiresAt }, network }`. |
| `POST /console-api/devices/pair` | `{ "code": "123456" }` or `{ "token": "<raw-token>" }`, plus optional `name` | Pairs the calling device. See Authentication. |
| `PATCH /console-api/devices/:id` | `{ "name": "Lando's phone" }` and/or `{ "lifetimeDays": 30 }` or `{ "lifetimeDays": null }` | **Host only.** Renames the device and/or sets its lifetime from now. `lifetimeDays` is a whole number from 1 to 3650, or `null` for never. Returns `{ device, devices }`. Both fields are checked before anything is written, so an invalid `lifetimeDays` leaves the name unchanged. An empty body returns `400`. |
| `PATCH /console-api/devices/settings` | `{ "defaultLifetimeDays": 7 }` or `{ "defaultLifetimeDays": null }` | **Host only.** Sets the lifetime given to devices paired from now on. Existing devices keep their own expiry. Returns `{ settings }`. A missing key or an out-of-range value returns `400`. |
| `DELETE /console-api/devices/:id` | — | **Host only.** Revokes the device immediately and closes its event streams. Returns `{ devices }`. |

Default lifetime: 7 days. Devices in a file written before lifetimes existed have no expiry and stay trusted. A missing or invalid `defaultLifetimeDays` in the file falls back to 7.

### Network access

Network access settings are saved in `CONSOLE_ACCESS` (default `~/.web-dev-dashboard/access.json`). They are set from the **Devices** tab, and they take effect after the console restarts. Both routes are **host only**.

| Method & Path | Body | Description |
|---|---|---|
| `GET /console-api/access` | — | Returns `{ settings, running, pending, restartRequired }`. `settings` is the saved `{ lan, tls: { enabled, certFile, keyFile } }`. `running` is what the console is using now, and `pending` is what a restart would use. Each is `{ host, lanEnabled, protocol, tls?, hostOverridden, tlsOverridden }`. |
| `PATCH /console-api/access` | `{ "lan": true, "tls": { "enabled": true, "certFile": "C:\\certs\\pc.pem", "keyFile": "C:\\certs\\pc.key" } }` | Changes any of the saved settings; omitted keys keep their value. `certFile` and `keyFile` may be `null` to clear them. When HTTPS is turned on, the certificate and key are loaded to check them before the file is written, and a bad change returns `400` with the file unchanged. Returns the same view as `GET`. Returns `501` if the server was started without access settings. |

Restart the console with `POST /console-api/console/restart` to apply a change. `GET /console-api/state` and `GET /console-api/devices` report the network as `network: { port, lanUrls, lanEnabled, protocol, isLocalClient, currentDeviceId }`. `lanUrls` is empty unless network access is on, and `protocol` is `https` when HTTPS is on.

With HTTPS on, the pairing cookie gets the `Secure` attribute, so browsers send it only over HTTPS.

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
#    (the console must have network access on; see Network access)
curl -s -H "Authorization: Bearer YOUR_DEVICE_TOKEN" http://192.168.1.42:5190/console-api/services

# 8. Send a JSON body (Content-Type is required for any request with a body)
curl -s -X POST -H "Content-Type: application/json" -d '{"args":"--full"}' \
  http://127.0.0.1:5190/console-api/scripts/primary/build/run
```
