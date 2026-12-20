# web-dev-dashboard

A dashboard that runs on your PC and shows everything a project starts while you work on it: its
dev and preview servers, its package.json scripts, and the other copies of the project on disk.
Phones and tablets on the same Wi-Fi can open it once they are paired.

## What you get

- **Apps & Health:** start, stop, restart and open the project's servers. It checks that they
  respond, and it notices servers you started yourself in another terminal.
- **Commands:** the package.json scripts, each with a description taken from the command it runs
  (see [Commands](#commands)). Scripts that finish run here with live output. Servers and scripts
  that publish or ask questions are left to Apps & Health or your terminal.
- **Environments:** the project folder plus any other checkout or worktree you register, so you can
  see which copy is running.
- **Devices:** pair a phone or tablet with a QR code or a six-digit code, and revoke it later.

## Set it up with an AI agent

Ask your AI coding agent to set the dashboard up for your project. From the project's folder, paste:

> Set up web-dev-dashboard for this project. Follow the instructions at
> https://github.com/frank-orellana/web-dev-dashboard/blob/main/docs/for-agents.md

The agent clones the dashboard into a folder of its own, starts it for the project, and checks what it
finds. It asks you before it pairs a device or changes who can connect.

Agents that call the dashboard's HTTP API read [API.md](API.md). Agents that change the dashboard's
own code read [AGENTS.md](AGENTS.md).

## Run it

Node.js 22.18 or newer is needed, because the server runs its TypeScript directly.

```sh
npm install        # once, in the dashboard's folder
npm run serve      # then open http://localhost:5190
```

The dashboard manages the folder named by `CONSOLE_ROOT`, or its own folder when that is not set.
To manage another project, set `CONSOLE_ROOT` first:

```sh
CONSOLE_ROOT=/path/to/project npm run serve               # macOS, Linux
```

```powershell
$env:CONSOLE_ROOT = "C:\path\to\project"; npm run serve   # Windows PowerShell
```

The browser UI is built into `dist/`. After you change anything under `src/`, run
`npm run build:app` so the server shows the change.

When the managed folder is the dashboard's own folder, the dashboard lists itself as a service. It
shows as running, with an Open button, because it is the process serving the page. Restart or stop
it from the header.

## Pair a phone or tablet

Pairing lets a device control the dashboard. Localhost is always trusted; every other device must
be paired once.

1. On the PC, open **Devices** and choose **Generate Pairing Code**.
2. Scan the QR code with the phone's camera. The phone opens the dashboard and pairs itself.
   Or open the LAN address on the phone and type the six-digit code.

A code or QR code works once and expires after five minutes. If the PC has more than one LAN
address (Wi-Fi, a virtual adapter, a VPN), pick the one the phone can reach from the **Address in
the QR code** list. The device list refreshes every 30 seconds while a code is on screen; **Refresh**
updates it at any time.

A paired device stays trusted for **7 days** by default. Change that for devices paired from now on
with **Lifetime for new devices**, or set a lifetime for one device, including **Never expires**.
An expired device stays in the list marked **Expired** and cannot connect until you give it a new
lifetime. Use **Rename** to change a device's name, and **Revoke** to remove access at once.

## How trusted devices are recognized and stored

Trusted devices are kept in a plain JSON file, not a database. It is `devices.json` in
`~/.web-dev-dashboard/`, or the path set in `CONSOLE_DEVICES`. For each device the file holds the
name, the pairing and last-seen times, the expiry, and a SHA-256 hash of the device's secret. The
secret itself is never stored, so a copy of the file cannot be used to sign in. Deleting the file
forgets every device.

How a device proves who it is depends on the client:

- **Browsers** receive a cookie named `web_dev_dashboard_device` when they pair. It is `HttpOnly`,
  so page scripts cannot read it, and `SameSite=Lax`. It is scoped to the host, not the port, so
  other dev servers on the same address see it too. Its `Max-Age` matches the device's lifetime, or
  one year when the lifetime is **Never expires**. The browser keeps it in its own persistent
  storage until then.
- **Scripts, agents and the `guard` helper** do not use cookies. The pairing response returns a
  token once, and they send it as `Authorization: Bearer <token>`.

On each request the console takes the cookie or the Bearer token, hashes it with SHA-256, and
compares it with the stored hashes in constant time. A device whose expiry has passed is refused
even if its cookie is still in the browser. The last-seen time is saved at most once a minute, so it
can trail the real time by up to a minute.

Localhost is always trusted and never needs a device. Pairing codes are held in memory only: they
expire after five minutes, and a console restart discards them.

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
`dev-console.json` always wins.

## Configure a project: dev-console.json

Add a `dev-console.json` file to the project's root to change what the dashboard shows. It is
checked against `dev-console.schema.json`, which the package exports.

| Key | Meaning |
|---|---|
| `services` | Long-running servers to start, stop and health-check. Without this, a `dev` or `start` script and a `preview` script are found automatically. |
| `toolsDirs` | Folders (relative to the project) whose sub-folders with a `dev` script are listed as tool apps. Nothing is scanned unless named here. |
| `commandDocs` | A markdown file whose tables pair a purpose with a run command, used to describe scripts the `scripts` key does not cover. |
| `scripts` | Documentation for each `package.json` script: `summary`, `details`, `category`, `runnable`, `reason`, `params`, `examples`. |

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
`false`, so the tool only has to stop there. The check reads the same device list as the dashboard,
so the tool must see the same `CONSOLE_DEVICES` file, and `CONSOLE_PORT` must match the dashboard's
port when that is not the default.

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `CONSOLE_PORT` | `5190` | Port of the dashboard. |
| `CONSOLE_HOST` | `0.0.0.0` | Address the standalone server listens on. |
| `CONSOLE_ROOT` | the working folder | The project the dashboard manages. |
| `CONSOLE_ENVIRONMENTS` | `~/.web-dev-dashboard/environments.json` | Registered checkouts. |
| `CONSOLE_DEVICES` | `~/.web-dev-dashboard/devices.json` | Paired devices. |

## Develop it

The repository uses pnpm (see `packageManager` in `package.json`). The commands below are the
contributor workflow; the instructions above use npm.

```sh
pnpm install
pnpm dev                                  # the UI with hot reload; set CONSOLE_ROOT to manage a project
pnpm test                                 # unit tests (no project needed)
pnpm build                                # type check
pnpm build:app                            # build the UI served by the standalone server
```

The HTTP API is documented in [API.md](API.md).
