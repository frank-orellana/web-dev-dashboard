# web-dev-dashboard

A dashboard that runs on your PC and shows everything a project starts while you work on it: its
dev and preview servers, its package.json scripts, and the other copies of the project on disk.
It listens on this PC only until you turn on network access, so other computers, phones and tablets
can open it only once you do and they are paired.

<img width="1923" height="1194" alt="image" src="https://github.com/user-attachments/assets/210f6086-0755-4edc-92c8-fbf43adca701" />

## What you get

- **Apps & Health:** start, stop, restart and open the project's servers. It checks that they
  respond, and it notices servers you started yourself in another terminal.
- **Commands:** the package.json scripts, each with a description taken from the command it runs
  (see [Commands](#commands)). Scripts that finish run here with live output. Servers and scripts
  that publish or ask questions are left to Apps & Health or your terminal. Star a command to list it under
  **Favorites** on every device.
- **Environments:** the project folder plus any other checkout or worktree you register, so you can
  see which copy is running.
- **Devices:** turn on network access (optionally HTTPS), pair another computer, phone or tablet with a
  link, QR code or six-digit code, and revoke it later. Everything in this tab is managed on the PC that runs the
  dashboard.

## Set it up with an AI agent

Ask your AI coding agent to set the dashboard up for your project. From the project's folder, paste:

> Set up web-dev-dashboard for this project. Follow the instructions at
> https://github.com/frank-orellana/web-dev-dashboard/blob/main/docs/for-agents.md

The agent clones the dashboard into a folder of its own, starts it for the project, and checks what it
finds. It asks you before it pairs a device or changes who can connect.

Agents that call the dashboard's HTTP API read [API.md](API.md). Agents that change the dashboard's
own code read [AGENTS.md](AGENTS.md).

## Run it

Node.js 22.18 or newer is needed, because the server runs its TypeScript directly. On macOS and Linux the
dashboard finds servers started outside it with `lsof` (or, on Linux, `ss`) and `ps`; without them it
still manages the servers it starts itself.

```sh
npm install        # once, in the dashboard's folder
npm run serve      # then open http://localhost:5190
```

The dashboard manages the folder named by `DASHBOARD_ROOT`, or its own folder when that is not set.
To manage another project, set `DASHBOARD_ROOT` first:

```sh
DASHBOARD_ROOT=/path/to/project npm run serve               # macOS, Linux
```

```powershell
$env:DASHBOARD_ROOT = "C:\path\to\project"; npm run serve   # Windows PowerShell
```

The browser UI is built into `dist/`. After you change anything under `src/`, run
`npm run build:app` so the server shows the change.

### Running more than one

A PC has one dashboard by default. Starting it again is safe:

- If a dashboard is already running on the port, the new start adds its folder to that dashboard
  (as a project it lists) and exits. Open the running dashboard to see the project.
- If another program holds the port, or `--new` is given, the dashboard starts on the next free port
  and prints the address.
- `pnpm dev` never joins another dashboard. It runs on the next free port when the default one is busy.

```sh
npm run serve -- --new              # a separate dashboard, on the next free port
npm run serve -- --port 6000        # start from port 6000 instead of DASHBOARD_PORT
```

Trusted devices, registered projects and network settings are shared by every dashboard of the same
Windows or macOS user. They live in `~/.web-dev-dashboard/` unless the variables below point elsewhere.

When the managed folder is the dashboard's own folder, the dashboard lists itself as a service. It
shows as running, with an Open button, because it is the process serving the page. Restart or stop
it from the header.

## What happens to running processes

Servers and commands started from the dashboard keep running when the dashboard restarts, stops, or
its terminal closes. The next dashboard that starts with the same settings takes them back, with their
status, output and **Stop** button. Stop them from the dashboard before you stop it if you do not want
them to stay, or set `DASHBOARD_STOP_ON_EXIT=1` to stop them with the dashboard.

Each one is recorded in a `runs` folder next to `environments.json`, with up to about 2 MB of its
output. The last five runs of each command and service are kept: pick one in the list at the top of its
log. The output is stored on disk, so treat that folder as you would a log file.

## Pair another device

Pairing lets a device control the dashboard. Localhost is always trusted; every other device must
be paired once. Other devices can pair only after network access is on (see
[Network access and HTTPS](#network-access-and-https)).

1. On the PC, open **Devices**, turn on **Allow devices on the network** under **Network access**,
   save, and restart the dashboard. Then choose **Generate Pairing Code**.
2. On the other device, open the pairing link, or scan the QR code with a phone's camera. The
   dashboard opens and pairs itself. Or open the LAN address there and type the six-digit code.

A code or QR code works once and expires after five minutes. If the PC has more than one LAN
address (Wi-Fi, a virtual adapter, a VPN), pick the one the other device can reach from the **Address in
the QR code** list. The device list refreshes every 30 seconds while a code is on screen; **Refresh**
updates it at any time.

A paired device stays trusted for **30 days** by default. Change that for devices paired from now on
with **Lifetime for new devices**, or set a lifetime for one device, including **Never expires**.
An expired device stays in the list marked **Expired** and cannot connect until you give it a new
lifetime. Use **Rename** to change a device's name, and **Revoke** to remove access at once.

## Network access and HTTPS

The dashboard starts on this PC only: its address is `127.0.0.1`, so no other computer or phone can
reach it. The **Network access** card on the **Devices** tab changes that. Only the PC that runs the
dashboard can use the card.

- **Allow devices on the network** makes the dashboard listen on every network interface. The LAN
  addresses it finds appear under **Devices**, and the pairing code and QR code become available.
- **Use HTTPS** serves the dashboard over HTTPS. Enter the path to a certificate file and its private
  key, both in PEM format. The dashboard checks that they load before it saves the change. Each device must
  trust the certificate. A self-signed certificate shows a warning on each device until it is installed
  there. The card can make one for this PC: **Create certificate for this PC** writes a certificate and
  key into the `tls` folder next to `access.json` and fills in the two paths. Save the settings to use it.
  The certificate covers `localhost`, this PC's host name and its LAN addresses at the time, so make a
  new one when the address changes.
- **Sign it with a local certificate authority** (optional, off by default) makes an authority once, in
  `ca.pem` and `ca-key.pem` in the same folder, and signs the certificate with it. Install the authority's
  certificate on each device and its warnings stop, also after you make new certificates. Get it from the
  **Download the authority certificate** link, or on another device from
  `https://<this PC's address>:<port>/dashboard-api/ca.crt`, and compare the SHA-256 fingerprint the card
  shows. On this PC, Windows installs it with `certutil -user -addstore Root ca.pem`. The authority can only
  vouch for `localhost`, this PC's host name, `.local` names and private network addresses, so its key cannot
  be used to impersonate a public website. It lasts five years; keep `ca-key.pem` private, and remove the
  authority from your devices if you stop using it.

Both settings are saved in `access.json` in `~/.web-dev-dashboard/`, or the path set in
`DASHBOARD_ACCESS`. They take effect after the dashboard restarts; the card shows a **Restart dashboard**
button when a restart is needed. Environment variables override the saved settings (see
[Environment variables](#environment-variables)), and the card says so when one does.

Use HTTPS whenever devices other than this PC will connect. Over plain HTTP, the pairing tokens
travel unencrypted, so anyone on the same network can read it.

An SSH tunnel was considered and not offered. It would need an SSH server on this PC and an SSH client,
with keys, on every phone. Worse, the dashboard would see the tunnel as the PC itself: the connection
comes from the loopback address and carries a `localhost` host name, which the dashboard treats as the
host. A tunnel would therefore skip pairing entirely. Use a certificate instead.

## How trusted devices are recognized and stored

Trusted devices are kept in a plain JSON file, not a database. It is `devices.json` in
`~/.web-dev-dashboard/`, or the path set in `DASHBOARD_DEVICES`. For each device the file holds the
name, the pairing and last-seen times, the expiry, and a SHA-256 hash of the device's secret. The
secret itself is never stored, so a copy of the file cannot be used to sign in. Deleting the file
forgets every device.

How a device proves who it is depends on the client:

Pairing gives a device two separate tokens:

- **The dashboard token** opens the dashboard's own API. The dashboard page keeps it in the browser's
  local storage, which belongs to that address and port only, and sends it as
  `Authorization: Bearer <token>`. It is never a cookie, so another server on the same address does not
  receive it. Scripts and agents use the same token and header: the pairing response returns it once.
- **The tool token** opens the tools you protect with `web-dev-dashboard/guard`. A page load cannot carry a
  header, so it travels as a cookie named `web_dev_dashboard_tool` (`HttpOnly`, `SameSite=Lax`). Cookies
  ignore ports, so every server on this PC's address sees it. That is why it opens nothing in the
  dashboard. Its `Max-Age` matches the device's lifetime, or one year when the lifetime is
  **Never expires**.

On each request the dashboard hashes the token with SHA-256 and compares it with the stored hashes in
constant time. The dashboard API accepts only the dashboard token, and the guard accepts only the tool
token. A device whose expiry has passed is refused even if its token is still in the browser. The last-seen time is saved at most once a minute, so it
can trail the real time by up to a minute.

With HTTPS on, the same port sends `http://` requests on to `https://`, so old links and bookmarks keep
working.

A paired device can end its own access with **Log out**. A device that is revoked or expires goes back to
the pairing screen. Turning HTTPS on or off changes the dashboard's address, so devices have to pair again.

Localhost is always trusted and never needs a device. Pairing codes are held in memory only: they
expire after five minutes, and a dashboard restart discards them.

## Commands

The dashboard reads each script's command and recognizes the program it runs, so most scripts need
no documentation. Some examples:

| Script | What the dashboard shows |
|---|---|
| `"dev": "vite"` | Starts the Vite dev server with hot reload. A server, so it runs from Apps & Health. |
| `"build": "vite build"` | Builds the app for production with Vite. Runs here. |
| `"check": "vue-tsc --noEmit"` | Type-checks Vue and TypeScript sources. Runs here. |
| `"serve": "node server/standalone.ts"` | Runs the server in `server/standalone.ts`. A server, so it is not run here. |
| `"release": "npm publish"` | Publishes the package. Left to your terminal. |
| `"migrate": "prisma migrate dev"` | Asks questions in the terminal. Left to your terminal. |

Wrappers such as `cross-env`, `npx` and `pnpm exec` are looked through, and a `&&` chain is
described one step after another. Recognized programs include dev servers and bundlers (Vite, Next,
Nuxt, Astro, Angular, webpack, esbuild, tsup, Rollup), type checkers and linters (tsc, vue-tsc,
ESLint, Prettier, Biome), test runners (Vitest, Jest, Playwright, Cypress, `node --test`), Tailwind
and Sass, Prisma, and deploy tools. A script that runs something unknown keeps a generic
description.

Recognition only fills in what is missing. A description, category or runnable setting in
`dev-dashboard.json` always wins.

## Configure a project: dev-dashboard.json

Add a `dev-dashboard.json` file to the project's root to change what the dashboard shows. It is
checked against `dev-dashboard.schema.json`, which the package exports.

| Key | Meaning |
|---|---|
| `services` | Long-running servers to start, stop and health-check. Without this, a `dev` or `start` script and a `preview` script are found automatically. |
| `toolsDirs` | Folders (relative to the project) whose sub-folders with a `dev` script are listed as tool apps. Nothing is scanned unless named here. |
| `commandDocs` | A markdown file whose tables pair a purpose with a run command, used to describe scripts the `scripts` key does not cover. |
| `title` | The browser tab title. Without it the tab says `WDD - <project name>`, or `WDD` when the dashboard runs in its own folder. With more than one environment, the name of the environment on screen follows, as in `WDD - <project name> - <environment name>`. |
| `params` | On a script or service: the arguments offered under **Options**. A name such as `--headed` is a checkbox, `--target <web \| android>` a list, and anything that takes a value a text field. `type` (`flag`, `select`, `multiselect`, `text`), `options` and `separator` override that. Values cannot hold quotes or shell characters. |
| `scripts` | Documentation for each `package.json` script: `summary`, `details`, `category`, `runnable`, `reason`, `params`, `examples`. |

## Security

The dashboard is a control panel for your own projects. Anyone who can use it can start the
servers and scripts it lists, so keep it to devices you own, and to networks you trust.

**Pairing a device trusts it like this PC.** Pair only devices you would let run commands as you. What
the dashboard defends against is everyone else: devices that are not paired, other websites, and the
settings of folders you only look at.

**What this PC can do and what a paired device can do**

- A paired device (a phone, a tablet, or another computer that pairs) can see the apps, health,
  scripts, logs, and device list. It can start and stop services and run `package.json` scripts.
- Only this PC can add or remove folders, add a custom service command, pair devices, rename,
  revoke or change the lifetime of a device, change network access, and restart or stop the dashboard.
  Other devices get `403 host_only` for these, and the controls are hidden from them. This keeps
  decisions about trust on this PC; it is not a sandbox for paired devices.

**Shell-level control.** The dashboard runs commands through a shell as the user who started it, with
that user's files and permissions. A registered folder runs whatever its `package.json` scripts and
`dev-dashboard.json` describe when a service or script from it starts. So:

- Registering a folder means trusting its code. Its `package.json` scripts and any `dev-dashboard.json`
  custom service command run as you when you start them, from this PC or from a paired device.
- A paired device can start any command set up in a registered folder, and pass arguments to its
  scripts. Arguments that contain shell operators or quoting (`;`, `&`, `|`, `<`, `>`, backticks,
  `$(`, quotes and similar) are refused with `400`, so an argument cannot chain another command. Flags
  are passed through, and many tools have flags that delete or write files or load code, so a paired
  device can do what you can do.
- Logs and the state the dashboard shows include the command lines and the output of your servers. If a
  script prints a secret, paired devices can read it.

**Requests from browsers and other sites.** The dashboard refuses a request that comes from another
website (an `Origin` or `Sec-Fetch-Site` header that does not match the dashboard), and a request from
this PC that is addressed to a name other than `localhost`, `127.0.0.1` or `[::1]`. The second check
stops a web page on another site from using your browser to reach the dashboard through DNS
rebinding. Requests that change data must send `Content-Type: application/json`. Responses send
`X-Content-Type-Options`, `X-Frame-Options: DENY`, a `Referrer-Policy`, and a Content Security
Policy for the UI.

**Pairing.** A pairing code is six digits, works once, and expires after five minutes. After five
failed attempts from one address, or thirty in total within ten minutes, pairing is refused for ten
minutes. Anyone on the network can use up those attempts and so pause pairing for everyone for ten
minutes; the pairing screen says why it was refused. Device secrets are stored only as SHA-256 hashes.
Revoking a device also closes its open connections.

**Plain HTTP on a network.** Without HTTPS, pairing codes and device tokens travel unencrypted, and
anyone who can watch the network could copy a token and use the dashboard as that device. The Devices tab
warns about this while network access is on over HTTP. Turn on HTTPS, or pair only on a network you
trust.

**Folders you only look at.** To show a folder's branch and changes, the dashboard runs `git` with the
folder's own fsmonitor, hooks and filters turned off. Edits inside submodules are not shown.

**Proxies and tunnels.** The dashboard treats a request as coming from this PC when the connection comes
from this PC and the request is addressed to it: `localhost`, `127.0.0.1`, `[::1]`, or one of its own
network addresses. A proxy or tunnel on this PC that forwards outside requests would therefore look local
to the dashboard. Do not put one in front of the dashboard; use the
network access and HTTPS settings instead.

## Protect your own tools with the pairing

A tool you run yourself, such as a dev server opened from a phone or a small API, may listen on the
whole network. Anyone on that network can then reach it. The `guard` helper lets such a tool accept
only this PC and the devices paired in the dashboard:

```ts
import http from 'node:http';
import { allowDevice } from 'web-dev-dashboard/guard';

const server = http.createServer((req, res) => {
  if (!allowDevice(req, res)) return;   // a browser is sent to the pairing page; anything else gets 401
  // ...
});
```

`allowDevice` returns `true` for requests it lets through. For the others it answers and returns
`false`, so the tool only has to stop there. A request that a browser sends for a page on another host
gets `403`, even from this PC or a paired device; pages on the same host may use any port. So does
a request that another site's page makes without opening the tool as a page (an image, a script, a frame
or a fetch, told by the browser's `Sec-Fetch-*` headers); a link from another site still opens the tool.
Keep actions that change something on `POST`, `PUT`, `PATCH` or `DELETE`: a link can still open a `GET`
address. The check reads the same device list as the dashboard,
so the tool must see the same `DASHBOARD_DEVICES` file, and `DASHBOARD_PORT` must match the dashboard's
port when that is not the default.

**What the guard does not cover**

- **The tool cookie reaches every server on this PC's address.** Cookies ignore ports, so a paired
  phone sends its tool token to any web server it opens on this PC's address. A server that is not yours
  could log it and open the tools that use the guard as that device. It is sent over plain HTTP too, so that tools served that way work: with a tool on `http://`,
  someone watching the network can copy it even when the dashboard uses HTTPS. It cannot control the dashboard:
  the dashboard takes only the other token, which stays in the dashboard page's local storage. Revoke a
  device you no longer use.
- **Pages on any port of this PC count as the same site.** The dashboard checks the full origin, but the
  guard lets a page on another port of the same host call a tool, which is how a dev server calls its API.
  Any other local web server is trusted the same way.
- **A proxy in front of a tool can make every request look local.** If a dev server proxies requests to a
  tool that uses the guard and rewrites `Host` to `localhost` (Vite's `changeOrigin` does), every proxied
  request arrives from 127.0.0.1 with a local `Host`, and the guard lets it in without pairing. Use the
  guard in the server that faces the network.

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `DASHBOARD_PORT` | `5190` | Port of the dashboard. |
| `DASHBOARD_HOST` | `127.0.0.1` | Address the standalone server listens on. Set it to override the network access setting; `0.0.0.0` listens on every interface. |
| `DASHBOARD_TLS_CERT`, `DASHBOARD_TLS_KEY` | not set | Certificate and private key (PEM) that turn on HTTPS. Both are needed: the dashboard does not start with only one. They override the HTTPS settings in the Devices tab. |
| `DASHBOARD_ACCESS` | `~/.web-dev-dashboard/access.json` | Saved network access settings (the Devices tab). |
| `DASHBOARD_ROOT` | the working folder | The project the dashboard manages. |
| `DASHBOARD_STOP_ON_EXIT` | not set | Set to `1` to stop what the dashboard started when it stops or restarts. |
| `DASHBOARD_ENVIRONMENTS` | `~/.web-dev-dashboard/environments.json` | Registered checkouts. |
| `DASHBOARD_DEVICES` | `~/.web-dev-dashboard/devices.json` | Paired devices. |

## Develop it

The repository uses pnpm (see `packageManager` in `package.json`). The commands below are the
contributor workflow; the instructions above use npm.

```sh
pnpm install
pnpm dev                                  # the UI with hot reload; set DASHBOARD_ROOT to manage a project
pnpm lint                                 # ESLint for the TypeScript and the Vue components
pnpm test                                 # unit tests (no project needed)
pnpm test:ui                              # browser tests: builds the UI, then drives it in Chromium
pnpm build                                # type check
pnpm build:app                            # build the UI served by the standalone server
pnpm smoke:package                        # packs the package, installs it in an empty folder, runs its bin
```

The first time you run the browser tests, install the browser with `pnpm exec playwright install chromium`
(on Linux add `--with-deps`). The tests start their own dashboard on port 48391 with data in a temp
folder, so a dashboard you have open is not touched. Continuous integration runs all of this on Linux,
Windows and macOS.

The HTTP API is documented in [API.md](API.md).
