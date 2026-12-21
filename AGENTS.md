# AGENTS.md

Working notes for AI agents and developers on web-dev-dashboard. README.md says what the tool does
and how to use it; this file says how to change it.

## Map

- `server/`: Node side. Runs TypeScript directly (no build step).
  - `standalone.ts`: the `serve` entry point (port 5190 by default).
  - `launch.ts`: decides how a start behaves. Joins a dashboard already on the port (over its HTTP API),
    or picks a free port. Used by `standalone.ts` and `vite.config.ts`. Checks ports on both `127.0.0.1` and `0.0.0.0`.
  - `api.ts`: the `/dashboard-api/*` handler, shared by `standalone.ts` and the Vite dev middleware.
  - `tlsFront.ts`: with HTTPS, answers plain HTTP on the same port with a redirect. `fileCache.ts`: files read on
    every request or snapshot, parsed again only when they change.
  - `processManager.ts`: `DashboardManager`. Starts and stops processes, probes health, computes service state.
  - `runs.ts` and `runner.ts`: each started command runs under a detached runner that logs to a file, so it
    outlives the dashboard. Tests that start commands must stop them, or pass `stopOnExit: true`.
  - `discovery.ts`: reads a project's `package.json` and `dev-dashboard.json` into services and scripts.
  - `recognize.ts`: describes a script from the command it runs (a table of known programs).
  - `devices.ts`, `guard.ts`: pairing and trusted devices. `guard.ts` is exported as `web-dev-dashboard/guard`.
  - `access.ts`: network access settings (LAN on or off, optional HTTPS), read from `access.json` and
    the `DASHBOARD_HOST` / `DASHBOARD_TLS_*` variables. `AccessController` backs `GET`/`PATCH /access`.
  - `requestGuard.ts`: refuses cross-site requests, foreign `Host` names, and bodies without JSON.
    `pairingLimit.ts`: limits failed pairing attempts. `security.ts`: response headers, the UI's
    Content Security Policy, and `writePrivateFile` for the device and access files.
  - `store.ts`: registered environments. `externalDiscovery.ts`: listening ports and command lines.
  - `types.ts`: shared types. The UI imports it, type-only.
- `src/`: Vue 3 UI. One component per view in `src/components/`.
  - `src/i18n/locales/en.ts` and `es.ts` must have the same keys. `es` is typed from `en`, so a missing key fails `pnpm build`.
- `vite.config.ts`: the dev server, which also runs the dashboard API as middleware.
- `test/`: `node:test` files, one per module. `test/standalone.test.ts` runs the real server as a process.
- `e2e/`: Playwright browser tests (`pnpm test:ui`) with `playwright.config.ts` at the root. `e2e/serve.ts` starts
  the real server on throwaway data (port 48391), so tests never touch `~/.web-dev-dashboard/`.
- `scripts/smoke-package.mjs`: packs the package, installs it in an empty folder and runs its bin.
- `eslint.config.js`: lint rules. The `no-restricted-syntax` rules there are the "TypeScript and Node" rules below, enforced.
- `.github/workflows/ci.yml`: lint; tests on Linux, Windows and macOS; browser tests and the package check on Linux and Windows.
- `API.md`: HTTP API reference. `dev-dashboard.schema.json`: the `dev-dashboard.json` schema.
- `dist/`: built UI. Git-ignored; `pnpm serve` serves it.
- `lib/`: compiled server for the published package. Git-ignored; `pnpm build:lib` writes it. `bin` and
  the `web-dev-dashboard/guard` export point here, because Node does not strip TypeScript under
  `node_modules`. `prepack` builds `lib/` and `dist/` before `npm pack` or `npm publish`.

## Commands

```sh
pnpm install
pnpm dev            # UI with hot reload; the dashboard runs inside Vite
pnpm serve          # standalone dashboard on DASHBOARD_PORT (default 5190)
pnpm lint           # ESLint (TypeScript and Vue); also enforces `import type` and bans enum, namespace and parameter properties
pnpm test           # unit tests; no project needed
pnpm test:ui        # browser tests (builds dist/ first); needs `pnpm exec playwright install chromium` once
pnpm smoke:package  # npm pack, install the tarball in an empty folder, run its bin
pnpm build          # type check only (vue-tsc and tsc), does not bundle
pnpm build:app      # rebuilds dist/; needed before `pnpm serve` shows UI changes
pnpm build:lib      # compiles server/ to lib/ for the published package
```

If `pnpm add` crashes with an out-of-memory error on Windows, run the version pinned in
`package.json`'s `packageManager` field through npx instead: `npx --yes pnpm@10.34.10 add -D <pkg>`.

## Experiments without touching real data

- Use a spare port: `DASHBOARD_PORT=5299`.
- Point the stores at temp files: `DASHBOARD_ENVIRONMENTS` and `DASHBOARD_DEVICES`. The defaults live in
  `~/.web-dev-dashboard/`, which is the user's real data.
- `pnpm dev` already keeps its stores (environments, devices, access settings, certificate) in `.dev-data/` in this checkout, which is git-ignored. Only `pnpm serve` and the installed dashboard use `~/.web-dev-dashboard/`.
- Stop an instance you started with `POST http://127.0.0.1:<port>/dashboard-api/dashboard/stop`. Do not
  kill processes by name; stop only the ones you started.
- Tests must use temp directories (`mkdtemp`) and pass stores explicitly, never the default paths.

## Working on this codebase

- **Adding a program to command recognition:** add a rule in `RULE_LIST` in `server/recognize.ts` and
  a case in `test/recognize.test.ts`. A `dev-dashboard.json` entry always overrides recognition.
- **Adding a service state, skip reason, or kind:** update `server/types.ts`, the matching `en.ts` and
  `es.ts` entries, and every UI place that switches on it (`ServiceCard.vue`, `App.vue`'s health
  count, `CommandsView.vue`). Then run `pnpm build`.
- **Adding an HTTP endpoint or changing a response:** update `server/api.ts`, `API.md`, and
  `test/api.test.ts`.
- **Changing a `dev-dashboard.json` key:** update `server/types.ts`, `dev-dashboard.schema.json`, and the
  table in README.md.
- **Self-management:** when the managed folder is this package, discovery replaces the generic
  dev/start/preview services with one `dashboard` service (state `self`). Check changes to it with
  `test/self-dashboard.test.ts`, and with `pnpm serve` and `pnpm dev` on a spare port.
- **Threat model:** a paired device is trusted like the host PC. The threats are what someone can do
  without that trust: unpaired devices, other websites, and folders that are only being looked at. What
  a paired device can already do is not a vulnerability.
- **Security surface:** the dashboard listens on `127.0.0.1` by default. Network access (LAN) and HTTPS
  are switched on from the Devices tab, which saves `access.json`; `DASHBOARD_HOST` overrides it.
  Review `api.ts` (`isHostOnlyRoute`, the auth checks, the request guard) and `requestGuard.ts`
  before loosening any of them. A change to what a paired device may do belongs in the host-only list
  and in the UI gating (`DevicesView.vue`, `EnvironmentsView.vue`, `App.vue`'s `isHost`).

## TypeScript and Node

- Node runs the `.ts` files directly, so do not use TypeScript-only syntax it cannot strip: `enum`,
  `namespace`, and constructor parameter properties.
- Use `import type` for type-only imports. Relative imports keep their `.ts` extension.
- Do not index plain objects with names that come from users or scripts. Use `Object.hasOwn`, as
  `genericDocFor` does, so names like `constructor` do not match `Object.prototype`.
- Paths are compared case-insensitively with forward slashes (`isSameFolder`). Keep that in mind when
  comparing folders.

## Verify before saying done

1. `pnpm lint`
2. `pnpm test`
3. `pnpm build`
4. `pnpm test:ui` if anything under `src/` or the API changed. It builds the UI itself.
   If you changed `package.json`, `bin`, `exports` or the server's files, also run `pnpm smoke:package`:
   the source tree alone does not show whether the published package works.
5. For server behavior, run `pnpm serve` on a spare port and query `/dashboard-api/services` or
   `/dashboard-api/state`.

The browser tests cover the pages with network access off. They do not cover the pairing form (it appears only
with network access on), the pairing screen on another device, or the layout. If you did not look at the UI
yourself, say so in your summary.

## Git

- Small commits, one concern each. Each commit should pass `pnpm test` and `pnpm build`.
- Subject line: `Area: plain summary`, as in the history (`Tools:` for the dashboard, `Repo:` for
  tooling and config).
- Commit only when asked. Never commit `.env` files, credentials, or anything from
  `~/.web-dev-dashboard/`.
- Do not use `--no-verify`, and do not rewrite history that has been pushed.

## Pointers

- Behavior and usage: `README.md`
- HTTP API: `API.md`
- Manifest format: `dev-dashboard.schema.json`
- Shared types and state names: `server/types.ts`
- Pairing flow: `server/devices.ts`, `server/guard.ts`, `src/components/DevicesView.vue`,
  `src/components/PairingGate.vue`
