# Dev Dashboard HTTP API

The Dev Dashboard exposes a local HTTP+JSON API under `/dashboard-api/*` (default port `5190`, overridable via `DASHBOARD_PORT`) so AI agents, scripts, and other local or LAN apps can inspect service health, reuse already-running servers, and start, stop, or restart services without spawning duplicate processes.

## For agents: when to use this API

Before starting a dev server, preview server, local API, or tool app yourself:

1. **Ping the dashboard:** `GET http://127.0.0.1:5190/dashboard-api/health` (short timeout, ~1 s).
2. **If it responds `200 { "ok": true }`:** use the dashboard API to inspect (`GET /dashboard-api/services`) and manage (`ensure`, `restart`, `stop`) the service instead of launching a separate background process.
   - This avoids port collisions, shares logs in the user's dashboard UI, and detects if a server is already running from another terminal or another worktree (`otherEnv`).
3. **If the dashboard is not running (connection refused):** fall back to running the command directly as usual.

## Authentication

- **This PC:** always authorized without a token. That is a connection from loopback (`127.0.0.1`, `::1`) whose `Host` header is `localhost`, `127.0.0.1` or `[::1]`, or a connection this PC makes to one of its own network addresses whose `Host` header is that address (such as `http://192.168.1.5:5190` opened on this PC). The PC's host name does not count.
- **The dashboard listens on `127.0.0.1` by default.** Other devices can reach it only after network access is turned on in the `Devices` tab (or `DASHBOARD_HOST` is set) and the dashboard restarts. HTTPS is optional; see [Network access](#network-access).
- **Remote / LAN devices:** must pair once using a 6-digit code generated on the host (`Devices` tab or `POST /dashboard-api/devices/challenge`). The `Devices` tab also shows the same pairing link as a QR code (`http://<lan-address>:<port>/?pair=<token>`, or `https://` when HTTPS is on), which pairs a phone when scanned:
  - `POST /dashboard-api/devices/pair` with `{ "code": "123456", "name": "My Agent" }` returns `{ "ok": true, "device": {...}, "token": "<dashboard-token>", "toolToken": "<tool-token>" }` once, and sets the tool token as an `HttpOnly` cookie (`web_dev_dashboard_tool`).
  - Every request to `/dashboard-api/*` sends `Authorization: Bearer <dashboard-token>`. The dashboard page keeps the token in local storage; scripts and agents keep it themselves. The API refuses the cookie and the tool token.
  - `POST /dashboard-api/devices/tool-cookie` sets that cookie again for the device that asks, with a new tool token if it holds none that works. The page calls it on each load. A dashboard that keeps its devices elsewhere (`DASHBOARD_DEVICES`) adds a suffix to the cookie's name, so two dashboards do not overwrite each other's.
  - A paired device gives up its own access with `POST /dashboard-api/devices/logout`, which also clears the cookie.
  - A device paired without a name, or a label on the code, is named after its browser and system, such as `Firefox on Android`.
  - The tool token is for tools protected by `web-dev-dashboard/guard`, which accept it as that cookie or as a Bearer header. The guard refuses the dashboard token.
  - The cookie's `Max-Age` matches the device's lifetime: it is set at pairing time, and a year when the device never expires. The server checks the expiry on every request, so a stale cookie still ends at `expiresAt`.
  - A device past its `expiresAt` is refused like an unknown one. It stays listed with `expired: true` until it is renewed with `PATCH /dashboard-api/devices/:id` or revoked.
  - Unauthenticated remote requests receive `401 { "error": "untrusted_device", "pairingRequired": true }`.
  - Failed pairing attempts are limited: after 5 failures from one address, or 30 in total within 10 minutes, `POST /devices/pair` returns `429 { "error": "too_many_attempts" }` with a `Retry-After` header (seconds) for 10 minutes.

### Request rules

These apply to every request, from this PC or any other device:

- **Other websites are refused.** A request with an `Origin` header whose host differs from the dashboard's `Host`, or with `Sec-Fetch-Site: cross-site`, gets `403 { "error": "cross_site_request" }`.
- **Local requests must use a local name.** A request over loopback whose `Host` is not `localhost`, `127.0.0.1` or `[::1]` gets `403 { "error": "foreign_host" }`.
- **Bodies must be JSON.** A `POST`, `PUT`, `PATCH` or `DELETE` with a body and any `Content-Type` other than `application/json` gets `415 { "error": "unsupported_media_type" }`. Send `Content-Type: application/json` with every JSON body, including from scripts.
- **Host-only routes.** These routes return `403 { "error": "host_only" }` to any device other than this PC: `POST /devices/challenge`, `PATCH /devices/settings`, `PATCH` and `DELETE /devices/:id`, `GET` and `PATCH /access`, `POST /access/certificate`, `POST /environments`, `PATCH` and `DELETE /environments/:id`, `POST /dashboard/restart`, and `POST /dashboard/stop`.
- **Responses** include `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and `Cross-Origin-Resource-Policy: same-origin`. The UI pages also send a Content Security Policy.

### Environments

`PATCH /dashboard-api/environments/:id` (this PC only) takes `{ "name"?, "path"?, "customServices"? }` and returns `{ environment, state }`. The primary environment takes only `name`; an empty one restores the folder's own. A `path` change is refused while something started in the environment is running, or when another environment has that folder.

### Start arguments

`start`, `restart` and `ensure` on a service take `{ "args": "--port 1" }` when the service declares `params`; others refuse it. The same characters are refused as for scripts. A `restart` without `args` uses those of the last start.

### Starting beside another server

When something else holds a service's usual port at start, the service is left running beside it. Until it prints its own `localhost` address, its status has `awaitingUrl: true` and no `detectedUrl`, and the service's `url` belongs to the other server. Stopping it leaves the other one alone.

### Devices

Trusted devices are stored in `DASHBOARD_DEVICES` (default `~/.web-dev-dashboard/devices.json`). Only SHA-256 hashes of tokens are stored. Each device has `expiresAt` (ms since epoch, or `null` for never) and `expired`. The file is written readable only by its owner where the system supports file modes.

| Method & Path | Body | Description |
|---|---|---|
| `GET /dashboard-api/devices` | — | Returns `{ devices, challenges, network, settings }`. `settings.defaultLifetimeDays` is the lifetime given to devices paired from now on. Pending codes appear in `challenges` until they expire or are used. From a paired device, `challenges` lists only `{ label, expiresAt }`: the codes and tokens are shown only on this PC. |
| `POST /dashboard-api/devices/challenge` | `{ "label": "Phone" }` (optional) | **Host only.** Creates a one-time pairing code (5 minutes) and returns `{ challenge: { code, token, label, expiresAt }, network }`. |
| `POST /dashboard-api/devices/pair` | `{ "code": "123456" }` or `{ "token": "<raw-token>" }`, plus optional `name` | Pairs the calling device. See Authentication. |
| `PATCH /dashboard-api/devices/:id` | `{ "name": "Lando's phone" }` and/or `{ "lifetimeDays": 30 }` or `{ "lifetimeDays": null }` | **Host only.** Renames the device and/or sets its lifetime from now. `lifetimeDays` is a whole number from 1 to 3650, or `null` for never. Returns `{ device, devices }`. Both fields are checked before anything is written, so an invalid `lifetimeDays` leaves the name unchanged. An empty body returns `400`. |
| `PUT /dashboard-api/pins` | `{ "name": "test", "pinned": true }` | Adds or removes a favorite command, shared by every device. Returns `{ state }`; the state lists favorites in `pinnedScripts`. |
| `PATCH /dashboard-api/devices/settings` | `{ "defaultLifetimeDays": 30 }` or `{ "defaultLifetimeDays": null }` | **Host only.** Sets the lifetime given to devices paired from now on. Existing devices keep their own expiry. Returns `{ settings }`. A missing key or an out-of-range value returns `400`. |
| `DELETE /dashboard-api/devices/:id` | — | **Host only.** Revokes the device immediately and closes its event streams. Returns `{ devices }`. |

Default lifetime: 30 days. Devices in a file written before lifetimes existed have no expiry and stay trusted. A missing or invalid `defaultLifetimeDays` in the file falls back to 30.

### Network access

Network access settings are saved in `DASHBOARD_ACCESS` (default `~/.web-dev-dashboard/access.json`). They are set from the **Devices** tab, and they take effect after the dashboard restarts. Both routes are **host only**.

| Method & Path | Body | Description |
|---|---|---|
| `GET /dashboard-api/access` | — | Returns `{ settings, running, pending, restartRequired }`. `settings` is the saved `{ lan, tls: { enabled, certFile, keyFile } }`. `running` is what the dashboard is using now, and `pending` is what a restart would use. Each is `{ host, lanEnabled, protocol, tls?, hostOverridden, tlsOverridden }`. |
| `PATCH /dashboard-api/access` | `{ "lan": true, "tls": { "enabled": true, "certFile": "C:\\certs\\pc.pem", "keyFile": "C:\\certs\\pc.key" } }` | Changes any of the saved settings; omitted keys keep their value. `certFile` and `keyFile` may be `null` to clear them. When HTTPS is turned on, the certificate and key are loaded to check them before the file is written, and a bad change returns `400` with the file unchanged. Returns the same view as `GET`. Returns `501` if the server was started without access settings. |
| `GET /dashboard-api/ca.crt` | — | The local certificate authority's certificate, for installing on a device. Needs no pairing. `404` until one has been made. |
| `POST /dashboard-api/access/certificate` | `{ "authority": true }` (optional) | Makes a certificate for this PC, self-signed or signed by the local authority (made on first use, `tls/ca.pem` and `tls/ca-key.pem`, valid 5 years, limited to this PC and local addresses), valid for `localhost`, its host name and its LAN addresses, for 365 days. It is written to `tls/cert.pem` and `tls/key.pem` beside `access.json`, and returns `{ certFile, keyFile, names, expiresAt }`. It does not change the saved settings: save the two paths with `PATCH /access`, then restart. Returns `501` if the server was started without access settings. |

Restart the dashboard with `POST /dashboard-api/dashboard/restart` to apply a change. `GET /dashboard-api/state` and `GET /dashboard-api/devices` report the network as `network: { port, lanUrls, lanEnabled, protocol, isLocalClient, currentDeviceId }`. `lanUrls` is empty unless network access is on, and `protocol` is `https` when HTTPS is on.

`GET /dashboard-api/access` also returns `instance`, which changes when the dashboard restarts, and `restartError` when the last restart did not happen (the old process then keeps serving).

The tool cookie is not marked `Secure`, also with HTTPS on, so that browsers send it to guarded tools served over plain HTTP. The dashboard token is unaffected: it is never a cookie.

### Logs, scripts & dashboard lifecycle

## Environment targeting (`:envId`)

- Use `primary` for the dashboard's primary repository.
- Use `auto` together with `?path=<absolute-folder-path>` to resolve whichever registered environment matches your current working directory.

## Endpoints

### Discovery & health

| Method & Path | Description |
|---|---|
| `GET /dashboard-api` | Returns a compact JSON index of available endpoints. |
| `GET /dashboard-api/health` (alias `/ping`) | Fast liveness check: `{ ok, pid, port, uptimeMs, primaryEnvId, environments[] }`. |
| `GET /dashboard-api/state` | Full snapshot: the browser tab `title`, all environments, services, scripts, and network info. |
| `POST /dashboard-api/health/refresh` | Forces an immediate HTTP + listening-port probe across all environments. |

### Services (compact status, ensure, start, stop, restart)

| Method & Path | Query / Body | Description |
|---|---|---|
| `GET /dashboard-api/services` | `?env=primary` or `?path=<dir>`, `&refresh=true` | Compact list of services with `id`, `state`, `managed`, `url`, `pid`, `health`, `externalEnvName`, `externalPath`, `logKey`. |
| `GET /dashboard-api/services/:envId/:serviceId` | `?path=<dir>&refresh=true&tail=30` | Single service status plus optional last `N` log lines. |
| `POST /dashboard-api/services/:envId/:serviceId/ensure` | `?timeout=25000` or `{ "timeout": 25000 }` | **Idempotent:** if already `running` or `external`, returns immediately (`started: false`); otherwise starts it and waits until healthy. Returns `{ ready, started, url, status }`. |
| `POST /dashboard-api/services/:envId/:serviceId/start` | `?wait=true&timeout=25000` or `{ "wait": true }` | Starts the service. With `wait=true`, waits until healthy or crashed before returning. |
| `POST /dashboard-api/services/:envId/:serviceId/restart` | `?wait=true&timeout=25000` or `{ "wait": true }` | Stops the current process (including an external PID if detected) and starts a fresh instance from the environment folder. |
| `POST /dashboard-api/services/:envId/:serviceId/stop` | — | Stops the managed or detected external process for this service. |

Service `state` values:
- `running`: started by the dashboard and passing HTTP health checks.
- `starting`: started by the dashboard and still warming up.
- `external`: running from this environment's folder, started outside the dashboard.
- `otherEnv`: port/app is running from a different folder or registered environment (`externalEnvName` / `externalPath`).
- `self`: the dev dashboard itself (`kind: "dashboard"`), when the dashboard manages its own folder. It is serving the request, so it is always running. `ensure` returns it as ready; `start`, `stop` and `restart` return `400`. Use `POST /dashboard-api/dashboard/restart` or `/dashboard/stop` instead.
- `unhealthy` / `crashed` / `stopped`.

### Logs, scripts & dashboard lifecycle

| Method & Path | Query / Body | Description |
|---|---|---|
| `GET /dashboard-api/logs/:key` | `?tail=50` | Returns buffered log entries (`logKey` is returned on every service and script). |
| `DELETE /dashboard-api/logs/:key` | — | Clears buffered logs for `:key`. |
| `GET /dashboard-api/logs/:key/runs` | — | Earlier runs that have a log, newest first: `{ id, startedAt, finishedAt, exitCode }`. The running one is left out; up to 5 are kept. |
| `GET /dashboard-api/logs/:key/runs/:id` | — | One earlier run's output, as log entries. |
| `GET /dashboard-api/events` | `?log=<key>` | Server-sent events: `state` snapshots and one `log` event per new line of every log. With `log`, only that log: a `logs` event with everything buffered (`reset: true`), then batches of new lines. An empty `log` sends no log lines. |
| `POST /dashboard-api/scripts/:envId/:scriptName/run` | `{ "args": "--full" }` | Runs a runnable `package.json` script and returns `{ runState }`. |
| `POST /dashboard-api/scripts/:envId/:scriptName/stop` | — | Stops a running script. |
| `POST /dashboard-api/dashboard/restart` | — | Cleanly restarts the dashboard server itself. |
| `POST /dashboard-api/dashboard/stop` | — | Shuts down the dashboard server. What it started keeps running, unless `DASHBOARD_STOP_ON_EXIT=1`. |

## Quick examples

```sh
# 1. Check if the dashboard is running
curl -s http://127.0.0.1:5190/dashboard-api/health

# 2. List compact service statuses for the primary repo
curl -s "http://127.0.0.1:5190/dashboard-api/services?env=primary&refresh=true"

# 3. Ensure `dev` is running and wait until ready (idempotent)
curl -s -X POST http://127.0.0.1:5190/dashboard-api/services/primary/dev/ensure

# 4. Restart a tool server and wait until ready
curl -s -X POST "http://127.0.0.1:5190/dashboard-api/services/primary/tool:controller/restart?wait=true"

# 5. Stop a service
curl -s -X POST http://127.0.0.1:5190/dashboard-api/services/primary/preview/stop

# 6. Tail the last 40 log lines of `dev`
curl -s "http://127.0.0.1:5190/dashboard-api/logs/svc:primary:dev?tail=40"

# 7. Call from an authorized remote device using a Bearer token
#    (the dashboard must have network access on; see Network access)
curl -s -H "Authorization: Bearer YOUR_DEVICE_TOKEN" http://192.168.1.42:5190/dashboard-api/services

# 8. Send a JSON body (Content-Type is required for any request with a body)
curl -s -X POST -H "Content-Type: application/json" -d '{"args":"--full"}' \
  http://127.0.0.1:5190/dashboard-api/scripts/primary/build/run
```
